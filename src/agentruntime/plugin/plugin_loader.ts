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

import type { Context, Fiber, Plugin } from "@deepseek-ai/cordis";
import { PluginHost as CordisPluginHost } from "../../plugin/host.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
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
import { importCordisPluginModule, importPluginModule } from "./loader.ts";
import type { CordisPluginComponent } from "./cordis_package.ts";
import { PluginScope } from "./plugin_scope.ts";
import { resolvePluginGuardPolicy, type PluginGuardPolicy } from "./guard.ts";
import { BUILTIN_CORDIS_COMPONENTS } from "./builtin_cordis.ts";
import type { OpenSacCapabilityRegistration } from "../../plugin/services.ts";
import type { ContextContribution } from "../../contextfiles/contribution.ts";
import type { CompactionContribution } from "../../context/compaction_contribution.ts";
import {
  PLUGIN_PACKAGE_META,
  type PluginPackageMeta,
} from "../../plugin/plugin_meta.ts";
import { OPEN_SAC_APPEARANCE_SERVICE } from "../../../sdk/plugin/appearance.ts";
import { inspectDshAppearancePackage } from "./dsh_appearance.ts";
import {
  inspectDshClientPackage,
  type DshClientInspection,
} from "./dsh_client.ts";

/** The lifecycle state of one loaded plugin. */
export type PluginState = "active" | "pending" | "rejected";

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
  /** Mounts the compiled-in Cordis plugin modules on this host. */
  builtins?: boolean;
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
  /** Standard Cordis components; when present the package mounts as Cordis plugins. */
  cordisComponents?: CordisPluginComponent[];
  /** DSH WebUI client-half metadata from discovery, when declared. */
  dshClient?: DshClientInspection;
}

/**
 * Loads trusted plugin packages onto one Cordis composition root and projects
 * their contributions onto the Runtime's existing seams.
 */
export class PluginLoader {
  readonly #plugins = new Map<string, LoadedPlugin>();
  readonly #fibers = new Map<string, Fiber[]>();
  readonly #builtinFibers: Fiber[] = [];
  readonly #appearanceIncompatibilities = new Map<string, string>();
  readonly #cordis = new CordisPluginHost({ name: "opensac/p2-plugins" });
  readonly #ready: Promise<void>;
  readonly #onError: (pluginId: string, error: unknown) => void;
  readonly #isTrusted: (pluginId: string, source: PluginSource) => boolean;
  readonly #guard: PluginGuardPolicy;
  #shutdown = false;

  constructor(options: PluginLoaderOptions = {}) {
    this.#ready = this.#cordis.ready().then(async () => {
      if (options.builtins === true) await this.#mountBuiltins();
    });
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

  /** Resolves once the host and its compiled-in plugins have finished startup. */
  async ready(): Promise<void> {
    await this.#ready;
  }

  /** Mounts the compiled-in Cordis plugin modules on the shared host. */
  async #mountBuiltins(): Promise<void> {
    for (const entry of BUILTIN_CORDIS_COMPONENTS) {
      try {
        const meta: PluginPackageMeta = {
          id: entry.id,
          dir: "",
          source: "builtin",
        };
        const fiber = this.#cordis.useWithMeta(
          { [PLUGIN_PACKAGE_META]: meta },
          entry.component,
        );
        this.#builtinFibers.push(fiber);
        await fiber;
      } catch (err) {
        this.#onError(entry.id, err);
      }
    }
  }

  /** The active built-in capability registrations on this host. */
  capabilityContributions(): OpenSacCapabilityRegistration[] {
    return this.#cordis.capabilities.list();
  }

  /** Registry contributions from the active built-in Cordis plugins. */
  builtinRegistryContributions(): RegistryContribution[] {
    return this.#cordis.capabilities.registryContributions();
  }

  /** Context contributions from the active built-in Cordis plugins. */
  builtinContextContributions(): ContextContribution[] {
    return this.#cordis.capabilities.contextContributions();
  }

  /** Compression-policy contributions from the active built-in plugins. */
  builtinCompactionContributions(): CompactionContribution[] {
    return this.#cordis.capabilities.compactionContributions();
  }

  /** Look up a host service (diagnostics and tests). */
  service<T = unknown>(name: string): T | undefined {
    return this.#cordis.service<T>(name);
  }

  /** Appearance registrations on this host, after host startup. */
  async appearanceRegistrations() {
    await this.ready();
    return this.#cordis.appearance.registrations();
  }

  /** Reads one registered appearance resource after host startup. */
  async appearanceResource(themeId: string, slot: string) {
    await this.ready();
    return this.#cordis.appearance.readResource(themeId, slot);
  }

  /** Detected DSH appearance packages this host refused with a reason. */
  appearanceIncompatibilities(): Array<{ pluginId: string; reason: string }> {
    return [...this.#appearanceIncompatibilities.entries()].map(
      ([pluginId, reason]) => ({ pluginId, reason }),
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
    if (input.manifest.contributes.includes("cordis")) {
      return this.loadCordisPackage(input);
    }
    let module: PluginModule;
    try {
      module = await importPluginModule(pkg);
    } catch (err) {
      return this.rejected(input, errorText(err));
    }

    let scope: PluginScope | undefined;
    let fiber: Fiber;
    try {
      const meta: PluginPackageMeta = {
        id: input.id,
        dir: input.dir,
        source: input.source,
      };
      fiber = this.#cordis.useWithMeta(
        { [PLUGIN_PACKAGE_META]: meta },
        {
          name: `opensac/plugin/${input.id}`,
          inject: [OPEN_SAC_APPEARANCE_SERVICE],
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
                  pluginScope.contributeHook(
                    input.id,
                    point,
                    node,
                    this.#guard,
                  );
                },
              },
              events: {
                subscribe: (listener) => pluginScope.contributeEvent(listener),
              },
              appearance: {
                contribute: (contribution) => {
                  if (!input.manifest.contributes.includes("appearance")) {
                    throw new Error(
                      `plugin ${input.id}: appearance contribution is not declared in the manifest`,
                    );
                  }
                  pluginScope.contributeAppearance(contribution);
                },
              },
            };
            await module.register(context);
          },
        },
      );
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
    this.#fibers.set(input.id, [fiber]);
    this.#registerLoaderEntry(input, [fiber]);
    return plugin;
  }

  /** Mounts one standard Cordis package (dsh plugin) on the shared host. */
  private async loadCordisPackage(
    input: PluginPackageInput,
  ): Promise<LoadedPlugin> {
    const inspection = inspectDshAppearancePackage({
      dir: input.dir,
      pluginId: input.id,
    });
    // A package with a usable browser half is handled by the WebUI client
    // plugin host now, so an appearance-keyword package must not be rejected
    // here just because its theme work lives in client JavaScript.
    const client = input.dshClient ?? inspectPackageDshClient(input.dir);
    const hasWebuiClient = client?.declared === true && client.available;
    if (
      inspection.isAppearancePlugin &&
      inspection.contributions.length === 0 &&
      inspection.incompatibleReasons.length > 0 &&
      !hasWebuiClient
    ) {
      const reason = inspection.incompatibleReasons[0] ?? "";
      this.#appearanceIncompatibilities.set(input.id, reason);
      return this.rejected(input, reason);
    }
    const components = input.cordisComponents ?? [
      { id: input.id, entry: input.entry },
    ];
    const mounted: Array<{ fiber: Fiber; plugin?: Plugin }> = [];
    const meta: PluginPackageMeta = {
      id: input.id,
      dir: input.dir,
      source: input.source,
    };
    try {
      for (const component of components) {
        const plugin = await importCordisPluginModule(
          component.id,
          component.entry,
        );
        const fiber = this.#cordis.useWithMeta(
          { [PLUGIN_PACKAGE_META]: meta },
          plugin,
          component.config,
        );
        await fiber;
        mounted.push({ fiber, plugin });
      }
    } catch (err) {
      await Promise.all(mounted.map((entry) => entry.fiber.dispose()));
      return this.rejected(input, `mount failed: ${errorText(err)}`);
    }
    const pending = mounted.filter(
      (entry) => fiberState(entry.fiber) === FIBER_PENDING,
    );
    const failed = mounted.filter((entry) => {
      const state = fiberState(entry.fiber);
      return state !== FIBER_ACTIVE && state !== FIBER_PENDING;
    });
    if (failed.length > 0) {
      await Promise.all(mounted.map((entry) => entry.fiber.dispose()));
      return this.rejected(
        input,
        `component did not activate (state ${fiberState(failed[0]!.fiber)})`,
      );
    }
    if (pending.length === 0 && inspection.contributions.length > 0) {
      try {
        const appearanceFiber = this.#cordis.useWithMeta(
          { [PLUGIN_PACKAGE_META]: meta },
          {
            name: `opensac/appearance/${input.id}`,
            inject: [OPEN_SAC_APPEARANCE_SERVICE],
            apply: (ctx: Context) => {
              for (const contribution of inspection.contributions) {
                ctx.effect(() => ctx.opensacAppearance.register(contribution));
              }
            },
          },
        );
        await appearanceFiber;
        mounted.push({ fiber: appearanceFiber });
      } catch (err) {
        await Promise.all(mounted.map((entry) => entry.fiber.dispose()));
        return this.rejected(
          input,
          `appearance adapter failed: ${errorText(err)}`,
        );
      }
    }
    const reason =
      pending.length === 0
        ? ""
        : `waiting for services: ${missingServices(pending, this.#cordis).join(", ") || "required dependencies"}`;
    const plugin: LoadedPlugin = {
      id: input.id,
      source: input.source,
      manifest: input.manifest,
      state: pending.length === 0 ? "active" : "pending",
      reason,
      scope: undefined,
    };
    this.#plugins.set(input.id, plugin);
    const fibers = mounted.map((entry) => entry.fiber);
    this.#fibers.set(input.id, fibers);
    this.#registerLoaderEntry(input, fibers);
    return plugin;
  }

  /** Publishes one loaded package to dsh's `loader.entries()` compatibility view. */
  #registerLoaderEntry(input: PluginPackageInput, fibers: Fiber[]): void {
    const loader = this.#cordis.loader;
    if (loader === undefined) return;
    loader.setEntry(input.id, {
      options: {
        id: input.id,
        name: packageNameOf(input.dir) ?? input.id,
      },
      ...(fibers[0] === undefined ? {} : { fiber: fibers[0] }),
      disabled: false,
    });
  }

  /**
   * Removes one plugin and releases exactly its contributions. Idempotent, and
   * safe to call while runs are active: runs built after the release no longer
   * see the plugin's contributions.
   */
  async release(pluginId: string): Promise<void> {
    const plugin = this.#plugins.get(pluginId);
    const fibers = this.#fibers.get(pluginId);
    if (plugin === undefined && fibers === undefined) return;
    this.#plugins.delete(pluginId);
    this.#fibers.delete(pluginId);
    this.#appearanceIncompatibilities.delete(pluginId);
    this.#cordis.loader?.removeEntry(pluginId);
    if (fibers !== undefined) {
      await Promise.all(fibers.map((fiber) => fiber.dispose()));
    }
  }

  /** Releases every plugin and the shared Cordis composition root. */
  async shutdown(): Promise<void> {
    if (this.#shutdown) return;
    this.#shutdown = true;
    this.#plugins.clear();
    this.#fibers.clear();
    this.#builtinFibers.length = 0;
    this.#appearanceIncompatibilities.clear();
    this.#cordis.loader?.clear();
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

function packageNameOf(dir: string): string | undefined {
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(dir, "package.json")) as string,
    ) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.trim() !== ""
      ? parsed.name.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function inspectPackageDshClient(dir: string): DshClientInspection | undefined {
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(dir, "package.json")) as string,
    );
    return inspectDshClientPackage(dir, parsed);
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// `FiberState` is a const enum in @deepseek-ai/cordis; these are its stable
// numeric PENDING/ACTIVE values (the enum is not a runtime export).
const FIBER_PENDING = 0;
const FIBER_ACTIVE = 2;

function fiberState(fiber: Fiber): number {
  return (fiber as unknown as { state?: number }).state ?? FIBER_ACTIVE;
}

function missingServices(
  pending: ReadonlyArray<{ fiber: Fiber }>,
  host: CordisPluginHost,
): string[] {
  const missing = new Set<string>();
  for (const entry of pending) {
    const inject = (
      entry.fiber as unknown as { inject?: Record<string, unknown> }
    ).inject;
    if (inject === undefined || inject === null) continue;
    for (const name of Object.keys(inject)) {
      if (host.service(name) === undefined) missing.add(name);
    }
  }
  return [...missing].sort();
}
