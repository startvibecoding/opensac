// One plugin's reversible registration handle.
//
// A `PluginScope` records everything a plugin contributed across the three
// seams (tools, hook nodes, event observers) and releases them in reverse
// registration order — the same semantics as `HookScope` and
// `EventSubscriptionScope`, so the host's teardown has one rule to apply
// instead of three (proposal §6.3).
//
// Tool and hook contributions are *collected* here and applied later, when the
// Runtime builds a registry or an agent: a plugin installed while no run is
// active still contributes to the next one, and a plugin released mid-session
// stops contributing to every run built after the release. Event observers are
// recorded the same way; the Runtime attaches them to a run's hub when the run
// starts, so an observer's unsubscribe only detaches that observer.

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
import {
  namespacedContributionId,
  pluginToolContribution,
} from "./adapters.ts";
import {
  guardPluginHookNode,
  resolvePluginGuardPolicy,
  type PluginGuardPolicy,
} from "./guard.ts";

/** One recorded registration, in insertion order, with its inverse. */
interface ScopeEntry {
  readonly seam: "tools" | "hooks" | "events";
  readonly id: string;
  release(): void;
}

/** One recorded event observer and the entry that tracks it. */
interface EventSubscription {
  readonly listener: PluginEventListener;
  /** Detaches from the hub the Runtime attached the observer to. */
  detach: () => void;
  readonly entry: ScopeEntry;
}

/** The collected contributions of one plugin, keyed by hook point. */
export class PluginScope {
  readonly #entries: ScopeEntry[] = [];
  readonly #toolContributions: RegistryContribution[] = [];
  readonly #hookNodes = new Map<PluginHookPoint, HookNode<never, unknown>[]>();
  readonly #eventSubs: EventSubscription[] = [];
  #released = false;

  /** Records one tool contribution. */
  contributeTool(pluginId: string, contribution: PluginToolContribution): void {
    const id = namespacedContributionId(pluginId, contribution.id);
    const wrapped = pluginToolContribution(pluginId, contribution);
    this.#track("tools", id, () => {
      // Revoke from every registry the contribution reached: the scope does not
      // track the Runtime's registries, so the contribution carries that state.
      wrapped.release();
      const index = this.#toolContributions.findIndex(
        (entry) => entry.id === id,
      );
      if (index >= 0) this.#toolContributions.splice(index, 1);
    });
    this.#toolContributions.push(wrapped);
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
    const wrapped = guardPluginHookNode(
      pluginId,
      node,
      policy ?? resolvePluginGuardPolicy(),
    ) as HookNode<never, unknown>;
    this.#track("hooks", wrapped.id, () => {
      const nodes = this.#hookNodes.get(point) ?? [];
      const index = nodes.findIndex((entry) => entry.id === wrapped.id);
      if (index >= 0) nodes.splice(index, 1);
    });
    const nodes = this.#hookNodes.get(point) ?? [];
    nodes.push(wrapped);
    this.#hookNodes.set(point, nodes);
  }

  /**
   * Records one read-only event observer. `unsubscribe` is the placeholder
   * detach handle until the Runtime attaches the observer to a run hub.
   */
  contributeEvent(
    listener: PluginEventListener,
    unsubscribe: () => void,
  ): void {
    if (this.#released) {
      throw new Error("plugin scope already released (events)");
    }
    const sub: EventSubscription = {
      listener,
      detach: unsubscribe,
      entry: undefined as unknown as ScopeEntry,
    };
    const entry: ScopeEntry = {
      seam: "events",
      id: `events:${this.#eventSubs.length}:${listener.name || "anonymous"}`,
      release: () => {
        const index = this.#eventSubs.indexOf(sub);
        if (index >= 0) this.#eventSubs.splice(index, 1);
        sub.detach();
      },
    };
    (sub as { entry: ScopeEntry }).entry = entry;
    this.#entries.push(entry);
    this.#eventSubs.push(sub);
  }

  /**
   * Attaches the recorded observers to one run's observation hub. Each
   * subscription replaces the placeholder detach handle, so releasing the scope
   * (or one observer) detaches exactly that observer from that hub.
   */
  attachEvents(hub: RuntimeEventHub): void {
    for (const sub of this.#eventSubs) {
      sub.detach = hub.subscribe(sub.listener);
    }
  }

  /** Detaches one recorded observer; used by the handle `subscribe` returned. */
  releaseEvent(listener: PluginEventListener): void {
    const sub = this.#eventSubs.find((entry) => entry.listener === listener);
    if (sub === undefined) return;
    const subIndex = this.#eventSubs.indexOf(sub);
    if (subIndex >= 0) this.#eventSubs.splice(subIndex, 1);
    const entryIndex = this.#entries.indexOf(sub.entry);
    if (entryIndex >= 0) this.#entries.splice(entryIndex, 1);
    sub.detach();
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

  /** True after {@link release}. */
  get released(): boolean {
    return this.#released;
  }

  /** Removes this plugin's contributions in reverse order; idempotent. */
  release(): void {
    if (this.#released) return;
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      this.#entries[i].release();
    }
    this.#entries.length = 0;
    this.#toolContributions.length = 0;
    this.#hookNodes.clear();
    this.#eventSubs.length = 0;
    this.#released = true;
  }

  #track(
    seam: ScopeEntry["seam"],
    id: string,
    release: () => void,
  ): ScopeEntry {
    if (this.#released) {
      throw new Error(`plugin scope already released (${seam})`);
    }
    for (const entry of this.#entries) {
      if (entry.seam === seam && entry.id === id) {
        throw new Error(`duplicate plugin contribution id: ${id}`);
      }
    }
    const entry: ScopeEntry = { seam, id, release };
    this.#entries.push(entry);
    return entry;
  }
}

/** The hook rank every plugin node carries (after every kernel node). */
export const PLUGIN_HOOK_RANK = CONTRIBUTED_RANK;

/** The result type of a plugin hook node after adaptation. */
export type PluginHookResult = ToolCallBlockResult;
