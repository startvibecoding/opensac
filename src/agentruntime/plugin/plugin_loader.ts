// The P2 plugin package loader.
//
// Discovery, trust, manifest/apiVersion validation, dynamic import, and the
// public `register(context)` adaptation stay here because they are package
// boundaries, not a second plugin lifecycle. Every accepted package is mounted
// as a component on the one Cordis `PluginHost` in `src/plugin/`; its tools,
// hooks, and observers are Cordis effects owned by that plugin fiber.
//
// Every failure is an availability problem, never an ownership problem: a
// rejected or throwing plugin is recorded and skipped, and the host keeps
// serving the session. Plugin hook nodes stay at CONTRIBUTED_RANK, so the
// source policy and the ownership fence always run first.

import type { Fiber } from "cordis";
import { PluginHost as CordisPluginHost } from "../../plugin/host.ts";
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

/** One plugin the loader knows about. */
export interface LoadedPlugin {
  readonly id: string;
  readonly source: PluginSource;
  readonly manifest: PluginManifest;
  readonly state: PluginState;
  /** Why the plugin was rejected; empty while active. */
  readonly reason: string;
  readonly scope: PluginScope | undefined;
}

/** Construction options for the loader. */
export interface PluginLoaderOptions {
  /** Reports a plugin fault (load, register, or invalid contribution). */
  onError?: (pluginId: string, error: unknown) => void;
  /** Overrides the trust check (tests and the built-in path). */
  isTrusted?: (pluginId: string, source: PluginSource) => boolean;
  /**
   * Host-side hook guards (§6.5). Resolved from settings by the bootstrap; the
   * product defaults apply when a loader is constructed without one.
   */
  guard?: PluginGuardPolicy;
}

/** What a caller must supply to load one plugin package. */
export interface PluginPackageInput {
  id: string;
  /** Absolute path of the plugin package directory. */
  dir: string;
  /** Absolute path to the entry module inside the package. */
  entry: string;
  manifest: PluginManifest;
  source: PluginSource;
}

/**
 * Loads trusted plugin packages onto one Cordis composition root and projects
 * their contributions onto the Runtime's existing seams.
 */
export class PluginLoader {
  readonly #plugins = new Map<string, LoadedPlugin>();
  readonly #fibers = new Map<string, Fiber>();
  readonly #cordis = new CordisPluginHost({ name: "opensac/p2-plugins" });
  readonly #ready: Promise<void>;
  readonly #onError: (pluginId: string, error: unknown) => void;
  readonly #isTrusted: (pluginId: string, source: PluginSource) => boolean;
  readonly #guard: PluginGuardPolicy;
  #shutdown = false;

  constructor(options: PluginLoaderOptions = {}) {
    this.#ready = this.#cordis.ready();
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
   * Loads one plugin package. Never throws for a plugin problem: a failure is
   * recorded as a rejected plugin so one bad package cannot take the host (or a
   * session) down.
   */
  async load(input: PluginPackageInput): Promise<LoadedPlugin> {
    try {
      await this.#ready;
    } catch (err) {
      return this.rejected(
        input,
        `plugin host startup failed: ${errorText(err)}`,
      );
    }
    if (this.#shutdown)
      return this.rejected(input, "plugin loader is shut down");
    const existing = this.#plugins.get(input.id);
    if (existing !== undefined) await this.release(input.id);
    const pkg: PluginPackage = {
      id: input.id,
      dir: input.dir,
      entry: input.entry,
      manifest: input.manifest,
      source: input.source,
    };
    if (!this.#isTrusted(input.id, input.source)) {
      return this.rejected(
        input,
        "plugin is not trusted; run `opensac plugin install` to grant trust",
      );
    }
    const mismatch = apiVersionMismatch(input.manifest);
    if (mismatch !== undefined) return this.rejected(input, mismatch);
    let module: PluginModule;
    try {
      module = await importPluginModule(pkg);
    } catch (err) {
      return this.rejected(input, errorText(err));
    }

    let scope: PluginScope | undefined;
    let fiber: Fiber;
    try {
      fiber = this.#cordis.use({
        name: `opensac/plugin/${input.id}`,
        apply: async (ctx) => {
          const pluginScope = new PluginScope(ctx);
          scope = pluginScope;
          const context: PluginContext = {
            manifest: input.manifest,
            pluginId: input.id,
            tools: {
              contribute: (contribution) =>
                pluginScope.contributeTool(input.id, contribution),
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
                pluginScope.contributeHook(input.id, point, node, this.#guard);
              },
            },
            events: {
              subscribe: (listener) => pluginScope.contributeEvent(listener),
            },
          };
          await module.register(context);
        },
      });
    } catch (err) {
      return this.rejected(input, `register failed: ${errorText(err)}`);
    }
    try {
      await fiber;
    } catch (err) {
      // Cordis rolls back every effect registered before the failure. The fiber
      // is already unloaded, so no partial contribution can escape this package.
      return this.rejected(input, `register failed: ${errorText(err)}`);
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
    this.#fibers.set(input.id, fiber);
    return plugin;
  }

  /**
   * Removes one plugin and releases exactly its contributions. Idempotent, and
   * safe to call while runs are active: runs built after the release no longer
   * see the plugin's contributions.
   */
  async release(pluginId: string): Promise<void> {
    const plugin = this.#plugins.get(pluginId);
    const fiber = this.#fibers.get(pluginId);
    if (plugin === undefined && fiber === undefined) return;
    this.#plugins.delete(pluginId);
    this.#fibers.delete(pluginId);
    await fiber?.dispose();
  }

  /** Releases every plugin and the shared Cordis composition root. */
  async shutdown(): Promise<void> {
    if (this.#shutdown) return;
    this.#shutdown = true;
    this.#plugins.clear();
    this.#fibers.clear();
    await this.#cordis.dispose();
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

  private rejected(input: PluginPackageInput, reason: string): LoadedPlugin {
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
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
