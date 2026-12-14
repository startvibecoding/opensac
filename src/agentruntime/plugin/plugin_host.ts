// The PluginHost: the single door through which out-of-repo code enters the
// Runtime (proposal §6).
//
// Responsibilities, in order:
//   1. trust — a discovered plugin is loaded only if the user trusted its id
//      (built-ins are compiled in and trusted by construction);
//   2. manifest validation and API-version negotiation;
//   3. import of the entry module and `register(context)` under a fresh
//      `PluginScope`;
//   4. projection — the collected contributions are what adapters install when
//      they build a registry or an agent.
//
// Every failure is an availability problem, never an ownership problem: a
// rejected or throwing plugin is recorded and skipped, and the host keeps
// serving the session (the same reliability rule the rest of the Runtime
// follows). Nothing here may relax a kernel invariant — plugin hook nodes are
// contributed at CONTRIBUTED_RANK, so the source policy and the ownership fence
// always run first.

import type { HookNode } from "../hook_chain.ts";
import type { ToolCallBlockResult } from "../../agent/mod.ts";
import type { RegistryContribution } from "../../tools/contribution.ts";
import type { RuntimeEventHub } from "../event_hub.ts";
import {
  type PluginContext,
  type PluginEventListener,
  type PluginHookPoint,
  type PluginManifest,
  type PluginModule,
  type PluginSource,
} from "../../../sdk/plugin/types.ts";
import { isPluginTrusted } from "./trust.ts";
import { apiVersionMismatch, type PluginPackage } from "./manifest.ts";
import { importPluginModule } from "./loader.ts";
import { PluginScope } from "./plugin_scope.ts";
import { resolvePluginGuardPolicy, type PluginGuardPolicy } from "./guard.ts";

/** The lifecycle state of one loaded plugin. */
export type PluginState = "active" | "rejected";

/** One plugin the host knows about. */
export interface LoadedPlugin {
  readonly id: string;
  readonly source: PluginSource;
  readonly manifest: PluginManifest;
  readonly state: PluginState;
  /** Why the plugin was rejected; empty while active. */
  readonly reason: string;
  readonly scope: PluginScope | undefined;
}

/** Construction options for the host. */
export interface PluginHostOptions {
  /** Reports a plugin fault (load, register, or invalid contribution). */
  onError?: (pluginId: string, error: unknown) => void;
  /** Overrides the trust check (tests and the built-in path). */
  isTrusted?: (pluginId: string, source: PluginSource) => boolean;
  /**
   * Host-side hook guards (§6.5). Resolved from settings by the bootstrap; the
   * product defaults apply when a host is constructed without one.
   */
  guard?: PluginGuardPolicy;
}

/** What a caller must supply to load one plugin package. */
export interface PluginPackageInput {
  id: string;
  /** Absolute path of the plugin package directory. */
  dir: string;
  /** Absolute path of the entry module inside the package. */
  entry: string;
  manifest: PluginManifest;
  source: PluginSource;
}

export class PluginHost {
  readonly #plugins = new Map<string, LoadedPlugin>();
  readonly #onError: (pluginId: string, error: unknown) => void;
  readonly #isTrusted: (pluginId: string, source: PluginSource) => boolean;
  readonly #guard: PluginGuardPolicy;

  constructor(options: PluginHostOptions = {}) {
    this.#onError = options.onError ?? (() => {});
    this.#isTrusted =
      options.isTrusted ??
      ((pluginId, source) => source === "builtin" || isPluginTrusted(pluginId));
    this.#guard =
      options.guard ??
      resolvePluginGuardPolicy(undefined, (fault) =>
        this.#onError(fault.pluginId, new Error(fault.reason)),
      );
  }

  /** Every known plugin, in load order. */
  list(): LoadedPlugin[] {
    return [...this.#plugins.values()];
  }

  /** One known plugin, or undefined. */
  get(pluginId: string): LoadedPlugin | undefined {
    return this.#plugins.get(pluginId);
  }

  /** The active plugins only. */
  active(): LoadedPlugin[] {
    return this.list().filter((plugin) => plugin.state === "active");
  }

  /**
   * Loads one plugin package. Never throws: a failure is recorded as a rejected
   * plugin so one bad package cannot take the host (or a session) down.
   */
  async load(input: PluginPackageInput): Promise<LoadedPlugin> {
    const existing = this.#plugins.get(input.id);
    if (existing !== undefined) {
      this.release(input.id);
    }
    const pkg: PluginPackage = {
      id: input.id,
      dir: input.dir,
      entry: input.entry,
      manifest: input.manifest,
      source: input.source,
    };
    const rejected = (reason: string): LoadedPlugin => {
      const plugin: LoadedPlugin = {
        id: input.id,
        source: input.source,
        manifest: input.manifest,
        state: "rejected",
        reason,
        scope: undefined,
      };
      this.#plugins.set(input.id, plugin);
      this.#onError(input.id, new Error(reason));
      return plugin;
    };
    if (!this.#isTrusted(input.id, input.source)) {
      return rejected(
        "plugin is not trusted; run `opensac plugin install` to grant trust",
      );
    }
    const mismatch = apiVersionMismatch(input.manifest);
    if (mismatch !== undefined) {
      return rejected(mismatch);
    }
    let module: PluginModule;
    try {
      module = await importPluginModule(pkg);
    } catch (err) {
      return rejected(errorText(err));
    }
    const scope = new PluginScope();
    const context: PluginContext = {
      manifest: input.manifest,
      pluginId: input.id,
      tools: {
        contribute: (contribution) =>
          scope.contributeTool(input.id, contribution),
      },
      hooks: {
        contribute: (point, node) => {
          if (!(input.manifest.hooks ?? []).includes(point)) {
            throw new Error(
              `plugin ${input.id}: hook point ${point} is not declared in the manifest`,
            );
          }
          // Every contributed node goes through the host-side guards: the
          // budget, the size caps, and the fault isolation are the host's
          // invariants, not the plugin's promise (§6.5).
          scope.contributeHook(input.id, point, node, this.#guard);
        },
      },
      events: {
        subscribe: (listener) => {
          // The hub belongs to a run, so registering only records the observer;
          // the returned handle detaches exactly this observer.
          scope.contributeEvent(listener, () => {});
          return () => scope.releaseEvent(listener);
        },
      },
    };
    try {
      await module.register(context);
    } catch (err) {
      scope.release();
      return rejected(`register failed: ${errorText(err)}`);
    }
    const plugin: LoadedPlugin = {
      id: input.id,
      source: input.source,
      manifest: input.manifest,
      state: "active",
      reason: "",
      scope,
    };
    this.#plugins.set(input.id, plugin);
    return plugin;
  }

  /**
   * Removes one plugin and releases exactly its contributions. Idempotent, and
   * safe to call while runs are active: runs built after the release no longer
   * see the plugin's contributions.
   */
  release(pluginId: string): void {
    const plugin = this.#plugins.get(pluginId);
    if (plugin === undefined) return;
    plugin.scope?.release();
    this.#plugins.delete(pluginId);
  }

  /** Releases every plugin (coordinated shutdown). */
  shutdown(): void {
    for (const plugin of this.list()) {
      plugin.scope?.release();
    }
    this.#plugins.clear();
  }

  /** The tool contributions of every active plugin, in load order. */
  toolContributions(): RegistryContribution[] {
    const out: RegistryContribution[] = [];
    for (const plugin of this.active()) {
      out.push(...(plugin.scope?.toolContributions() ?? []));
    }
    return out;
  }

  /** The hook nodes contributed to one point, after every kernel node. */
  hookNodes(point: PluginHookPoint): HookNode<never, ToolCallBlockResult>[] {
    const out: HookNode<never, ToolCallBlockResult>[] = [];
    for (const plugin of this.active()) {
      for (const node of plugin.scope?.hookNodes(point) ?? []) {
        out.push(node as HookNode<never, ToolCallBlockResult>);
      }
    }
    return out;
  }

  /**
   * Attaches every active plugin's observers to one run's observation hub.
   * Each attachment is tracked by the plugin's scope, so releasing the plugin
   * detaches exactly its observers.
   */
  attachObservers(hub: RuntimeEventHub): void {
    for (const plugin of this.active()) {
      plugin.scope?.attachEvents(hub);
    }
  }

  /** The read-only event observers of every active plugin, in load order. */
  eventListeners(): PluginEventListener[] {
    const out: PluginEventListener[] = [];
    for (const plugin of this.active()) {
      out.push(...(plugin.scope?.eventListeners() ?? []));
    }
    return out;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
