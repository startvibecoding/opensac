// One plugin's Cordis-backed contribution scope.
//
// The P2 package loader keeps the public `register(context)` contract, but it
// mounts every package as a component on the one Cordis host in `src/plugin/`.
// Contributions are therefore ordinary Cordis effects: unloading the plugin
// fiber revokes its tools, hook nodes, and event observers in reverse order.
// This module keeps only the projected contribution lists the Runtime reads; it
// does not own a second lifecycle or teardown stack.

import type { Context, Disposable } from "@deepseek-ai/cordis";
import { CONTRIBUTED_RANK, type HookNode } from "../hook_chain.ts";
import type { ToolCallBlockResult } from "../../agent/mod.ts";
import type { RuntimeEventHub } from "../event_hub.ts";
import type { RegistryContribution } from "../../tools/contribution.ts";
import type {
  PluginEventListener,
  PluginHookPoint,
  PluginHookNode,
  PluginToolContribution,
} from "../../../sdk/plugin/types.ts";
import type { AppearanceContribution } from "../../../sdk/plugin/appearance.ts";
import {
  namespacedContributionId,
  pluginToolContribution,
} from "./adapters.ts";
import {
  guardPluginHookNode,
  resolvePluginGuardPolicy,
  type PluginGuardPolicy,
} from "./guard.ts";

/** One recorded observer and every run hub it is currently attached to. */
interface EventSubscription {
  readonly listener: PluginEventListener;
  readonly detaches: Set<() => void>;
  dispose: Disposable<unknown> | undefined;
}

/** The collected contributions of one plugin, owned by its Cordis fiber. */
export class PluginScope {
  readonly #ctx: Context;
  readonly #toolContributions: RegistryContribution[] = [];
  readonly #hookNodes = new Map<PluginHookPoint, HookNode<never, unknown>[]>();
  readonly #eventSubs: EventSubscription[] = [];
  readonly #toolIds = new Set<string>();
  readonly #hookIds = new Map<PluginHookPoint, Set<string>>();
  #released = false;

  constructor(ctx: Context) {
    this.#ctx = ctx;
    // Registered before any contribution, so LIFO effect teardown marks the
    // scope released only after every contribution has been revoked.
    ctx.effect(() => () => {
      this.#released = true;
    });
  }

  /** Records one tool contribution as a reversible Cordis effect. */
  contributeTool(pluginId: string, contribution: PluginToolContribution): void {
    this.#assertActive("tools");
    const id = namespacedContributionId(pluginId, contribution.id);
    if (this.#toolIds.has(id)) {
      throw new Error(`duplicate plugin contribution id: ${id}`);
    }
    this.#toolIds.add(id);
    const wrapped = pluginToolContribution(pluginId, contribution);
    this.#ctx.effect(() => {
      this.#toolContributions.push(wrapped);
      return () => {
        wrapped.release();
        const index = this.#toolContributions.indexOf(wrapped);
        if (index >= 0) this.#toolContributions.splice(index, 1);
        this.#toolIds.delete(id);
      };
    });
  }

  /**
   * Records one hook node on one declared hook point. The node is wrapped with
   * the host-side guards (§6.5) before it is collected, so a faulting plugin
   * degrades to a no-op instead of reaching the Agent's hook call.
   */
  contributeHook(
    pluginId: string,
    point: PluginHookPoint,
    node: PluginHookNode,
    policy?: PluginGuardPolicy,
  ): void {
    this.#assertActive("hooks");
    const wrapped = guardPluginHookNode(
      pluginId,
      node,
      policy ?? resolvePluginGuardPolicy(),
    ) as HookNode<never, unknown>;
    let ids = this.#hookIds.get(point);
    if (ids === undefined) {
      ids = new Set<string>();
      this.#hookIds.set(point, ids);
    }
    if (ids.has(wrapped.id)) {
      throw new Error(`duplicate plugin contribution id: ${wrapped.id}`);
    }
    ids.add(wrapped.id);
    this.#ctx.effect(() => {
      const nodes = this.#hookNodes.get(point) ?? [];
      nodes.push(wrapped);
      this.#hookNodes.set(point, nodes);
      return () => {
        const index = nodes.indexOf(wrapped);
        if (index >= 0) nodes.splice(index, 1);
        ids.delete(wrapped.id);
      };
    });
  }

  /**
   * Registers one appearance theme through the host service. The service owns
   * resource validation; this scope makes the registration an effect of the
   * plugin fiber so unloading revokes the theme with its contributions.
   */
  contributeAppearance(contribution: AppearanceContribution): void {
    this.#assertActive("appearance");
    this.#ctx.effect(() => this.#ctx.opensacAppearance.register(contribution));
  }

  /**
   * Records one read-only event observer. The returned handle detaches exactly
   * this subscription; unloading the owning fiber detaches every subscription.
   */
  contributeEvent(listener: PluginEventListener): () => void {
    this.#assertActive("events");
    const sub: EventSubscription = {
      listener,
      detaches: new Set(),
      dispose: undefined,
    };
    sub.dispose = this.#ctx.effect(() => {
      this.#eventSubs.push(sub);
      return () => {
        const index = this.#eventSubs.indexOf(sub);
        if (index >= 0) this.#eventSubs.splice(index, 1);
        for (const detach of sub.detaches) detach();
        sub.detaches.clear();
      };
    });
    return () => sub.dispose?.();
  }

  /**
   * Attaches the recorded observers to one run's observation hub. A plugin may
   * observe several runs; every attachment is retained until unsubscribe or
   * fiber unload, rather than overwriting the previous hub's detach handle.
   */
  attachEvents(hub: RuntimeEventHub): void {
    for (const sub of [...this.#eventSubs]) {
      sub.detaches.add(hub.subscribe(sub.listener));
    }
  }

  /** Detaches one recorded observer; used by the handle `subscribe` returned. */
  releaseEvent(listener: PluginEventListener): void {
    const sub = this.#eventSubs.find((entry) => entry.listener === listener);
    sub?.dispose?.();
  }

  /** The tool contributions to install when a registry is built. */
  toolContributions(): RegistryContribution[] {
    return [...this.#toolContributions];
  }

  /** The hook nodes contributed to one point, in registration order. */
  hookNodes(point: PluginHookPoint): HookNode<never, unknown>[] {
    return [...(this.#hookNodes.get(point) ?? [])];
  }

  /** The read-only event observers this plugin registered. */
  eventListeners(): PluginEventListener[] {
    return this.#eventSubs.map((sub) => sub.listener);
  }

  /** True after the owning Cordis fiber has torn down this scope. */
  get released(): boolean {
    return this.#released;
  }

  #assertActive(seam: string): void {
    if (this.#released) {
      throw new Error(`plugin scope already released (${seam})`);
    }
  }
}

/** The hook rank every plugin node carries (after every kernel node). */
export const PLUGIN_HOOK_RANK = CONTRIBUTED_RANK;

/** The result type of a plugin hook node after adaptation. */
export type PluginHookResult = ToolCallBlockResult;
