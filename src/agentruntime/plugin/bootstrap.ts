// The one place a host start turns discovered plugin packages into a live
// PluginLoader (P2).
//
// Both runtime owners — the shared Core host (`opensac core`, which serves the
// TUI and CLI print projections) and the ACP bridge (`opensac acp`) — call this
// once at construction and hand the resulting host to their session runtimes.
// Doing discovery in one place is what makes "the same plugin behaves the same
// through every entry point" a property of the Runtime rather than of each
// adapter (proposal §6.4, AGENTS.md "One source-of-truth resolver").
//
// Loading is best-effort by contract: every discovery issue and every rejected
// plugin is reported so a host can log it, and none of them fails startup.

import type { Settings } from "../../config/settings.ts";
import { discoverPlugins, type PluginDiscoveryIssue } from "./discovery.ts";
import { PluginLoader, type LoadedPlugin } from "./plugin_loader.ts";
import { resolvePluginGuardPolicy } from "./guard.ts";

export { PluginLoader };
export type { LoadedPlugin };

/** What a host start needs to load plugins. */
export interface PluginBootstrapInput {
  workDir: string;
  settings?: Settings;
  /** Reports a discovery issue or a rejected plugin (diagnostics only). */
  onIssue?: (issue: PluginDiscoveryIssue | LoadedPlugin) => void;
  /** Overrides the trust check (tests). */
  isTrusted?: (pluginId: string, source: string) => boolean;
}

/** The result of one plugin bootstrap. */
export interface PluginBootstrapResult {
  host: PluginLoader;
  /** Discovery issues plus rejected plugins, in report order. */
  issues: Array<PluginDiscoveryIssue | LoadedPlugin>;
  /** The plugins that loaded successfully. */
  loaded: LoadedPlugin[];
}

/**
 * One shared plugin host per Core host. Session runtimes and the Core
 * appearance projection both read this same instance, so there is one plugin
 * state and one lifecycle instead of a second host for management reads.
 */
export interface PluginHostProvider {
  /** Resolves the shared host, loading it on first use. */
  get(): Promise<PluginLoader>;
  /** Shuts the shared host down; safe to call repeatedly. */
  close(): Promise<void>;
}

/** Creates a lazy shared plugin-host provider over one bootstrap input. */
export function createPluginHostProvider(
  input: PluginBootstrapInput,
): PluginHostProvider {
  let pending: Promise<PluginLoader> | undefined;
  let closed = false;
  return {
    get(): Promise<PluginLoader> {
      if (closed) {
        return Promise.reject(new Error("plugin host provider is closed"));
      }
      if (pending === undefined) {
        const current = loadPluginsForHost(input).then((result) => result.host);
        pending = current;
        void current.catch(() => {
          if (pending === current) pending = undefined;
        });
      }
      return pending;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const current = pending;
      pending = undefined;
      if (current === undefined) return;
      try {
        const host = await current;
        await host.shutdown();
      } catch {
        // A bootstrap failure has no host to shut down.
      }
    },
  };
}

/**
 * Discovers, validates, and loads every trusted plugin package for one host
 * start. Never throws for a plugin problem: an unreadable package or a
 * rejected plugin is reported in `issues`.
 */
export async function loadPluginsForHost(
  input: PluginBootstrapInput,
): Promise<PluginBootstrapResult> {
  const host = new PluginLoader({
    builtins: true,
    ...(input.isTrusted === undefined ? {} : { isTrusted: input.isTrusted }),
    // The §6.5 guards are host policy resolved once from settings, so every
    // entry point enforces the same budget and the same size caps.
    guard: resolvePluginGuardPolicy(input.settings, (fault) => {
      input.onIssue?.({
        id: fault.pluginId,
        source: "declared",
        manifest: {
          id: fault.pluginId,
          entry: "",
          apiVersion: 0,
          contributes: [],
        },
        state: "rejected",
        reason: `hook ${fault.nodeId}: ${fault.reason}`,
        scope: undefined,
      });
    }),
    onError: (pluginId, error) => {
      input.onIssue?.({
        id: pluginId,
        source: "declared",
        manifest: {
          id: pluginId,
          entry: "",
          apiVersion: 0,
          contributes: [],
        },
        state: "rejected",
        reason: error instanceof Error ? error.message : String(error),
        scope: undefined,
      });
    },
  });
  const issues: Array<PluginDiscoveryIssue | LoadedPlugin> = [];
  const discovery = discoverPlugins({
    workDir: input.workDir,
    ...(input.settings === undefined ? {} : { settings: input.settings }),
  });
  for (const issue of discovery.issues) {
    issues.push(issue);
    input.onIssue?.(issue);
  }
  const loaded: LoadedPlugin[] = [];
  for (const plugin of discovery.plugins) {
    const result = await host.load({
      id: plugin.id,
      dir: plugin.dir,
      entry: plugin.entry,
      manifest: plugin.manifest,
      source: plugin.source,
      ...(plugin.cordisComponents === undefined
        ? {}
        : { cordisComponents: plugin.cordisComponents }),
      ...(plugin.dshClient === undefined
        ? {}
        : { dshClient: plugin.dshClient }),
    });
    if (result.state === "active") {
      loaded.push(result);
      continue;
    }
    issues.push(result);
    input.onIssue?.(result);
  }
  return { host, issues, loaded };
}
