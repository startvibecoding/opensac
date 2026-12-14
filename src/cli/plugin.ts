// The `opensac plugin` subcommand tree (P2).
//
// Plugin management is deliberately small: installing from a local package
// directory, listing what is discoverable and trusted, and removing an
// installed package (which also drops its trust). This command is the only
// writer of the trust record — discovery never grants trust implicitly
// (proposal §6.5).
//
// `list` never imports a plugin: it projects discovery plus trust state, so
// listing is safe even when a package on disk is broken or malicious.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { loadSettingsFor } from "../config/settings.ts";
import { discoverPlugins } from "../agentruntime/plugin/discovery.ts";
import {
  builtinPlugins,
  BUILTIN_PLUGIN_API_VERSION,
} from "../agentruntime/plugin/builtin.ts";
import { type StagedPluginPackage } from "../agentruntime/plugin/npm_source.ts";
import {
  installPluginPackage,
  removeInstalledPlugin,
} from "../agentruntime/plugin/management.ts";
import {
  createDshMarketController,
  type DshMarketSearchResult,
} from "../agentruntime/plugin/dsh_market.ts";
import {
  isPluginTrusted,
  pluginTrustPath,
} from "../agentruntime/plugin/trust.ts";

/** The subcommands `opensac plugin` accepts. */
export type PluginAction = "install" | "list" | "remove";

/** Options for one plugin management invocation. */
export interface PluginCommandOptions {
  action: PluginAction;
  /** Package path (`install`) or plugin id (`remove`). */
  argument?: string;
  json?: boolean;
  /** Injectable output for tests. */
  write?: (line: string) => void;
  /** Injectable working directory for tests. */
  workDir?: string;
  /**
   * Injectable npm staging step. Tests supply a package without touching the
   * network or the user's package manager; production uses the real one.
   */
  stagePackage?: (spec: string, stageDir: string) => StagedPluginPackage;
}

/** The outcome of one plugin management invocation. */
export interface PluginCommandResult {
  exitCode: number;
  /** Machine-readable projection for `--json`. */
  payload: Record<string, unknown>;
}

/** Options for the read-only dshmarket search subcommand. */
export interface PluginSearchOptions {
  /** Optional search query (joined positional terms). */
  argument?: string;
  category?: string;
  limit?: number;
  refresh?: boolean;
  json?: boolean;
  write?: (line: string) => void;
  workDir?: string;
  /** Injectable controller for tests. */
  controller?: ReturnType<typeof createDshMarketController>;
}

/** Runs one plugin management action and projects the chosen output format. */
export function executePluginCommand(
  opts: PluginCommandOptions,
): PluginCommandResult {
  const write = opts.write ?? ((line: string) => console.log(line));
  switch (opts.action) {
    case "install":
      return installPlugin(opts, write);
    case "list":
      return listPlugins(opts, write);
    case "remove":
      return removePlugin(opts, write);
    default:
      write(`  unknown plugin action: ${String(opts.action)}`);
      return { exitCode: 2, payload: { error: "unknown action" } };
  }
}

/** Searches the read-only dshmarket catalog and prints matching entries. */
export async function executePluginSearchCommand(
  opts: PluginSearchOptions,
): Promise<PluginCommandResult> {
  const write = opts.write ?? ((line: string) => console.log(line));
  const workDir = (opts.workDir ?? nodeRuntime.cwd()).trim();
  const settings = loadSettingsFor(workDir);
  const controller = opts.controller ?? createDshMarketController({ settings });
  let result: DshMarketSearchResult;
  try {
    result = await controller.search({
      ...(opts.argument === undefined || opts.argument.trim() === ""
        ? {}
        : { query: opts.argument.trim() }),
      ...(opts.category === undefined || opts.category.trim() === ""
        ? {}
        : { category: opts.category.trim() }),
      ...(opts.limit === undefined ? {} : { limit: opts.limit }),
      refresh: opts.refresh === true,
    });
  } catch (err) {
    write(`  ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 1, payload: { error: "search failed" } };
  }
  if (opts.json === true) {
    write(JSON.stringify(result));
    return {
      exitCode: 0,
      payload: result as unknown as Record<string, unknown>,
    };
  }
  if (!result.available) {
    write("  dshmarket catalog is disabled or unavailable.");
    return {
      exitCode: 0,
      payload: result as unknown as Record<string, unknown>,
    };
  }
  write("");
  write(
    `  dshmarket catalog (${result.source?.label ?? "catalog"}) — ${result.matched} match(es) of ${result.catalogCount}`,
  );
  for (const entry of result.entries) {
    const description =
      entry.description["en"] ?? entry.description["zh"] ?? "";
    write(
      `    ${entry.name}  [${entry.categories.join(", ")}]  ${entry.npm === null ? "not installable" : `npm: ${entry.npm}`}`,
    );
    if (description !== "") write(`      ${description}`);
    if (entry.url !== "") write(`      repo: ${entry.url}`);
    if (entry.installable && entry.installSource !== null) {
      write(`      install: opensac plugin install ${entry.installSource}`);
    } else {
      write(`      ${entry.installReason}`);
    }
  }
  if (result.entries.length === 0) write("    (no matching entries)");
  write("");
  return { exitCode: 0, payload: result as unknown as Record<string, unknown> };
}

/** Installs one plugin package: a local directory or an npm spec. */
function installPlugin(
  opts: PluginCommandOptions,
  write: (line: string) => void,
): PluginCommandResult {
  const source = (opts.argument ?? "").trim();
  if (source === "") {
    write("  usage: opensac plugin install <package-directory|npm-spec>");
    return { exitCode: 2, payload: { error: "package path is required" } };
  }
  try {
    const outcome = installPluginPackage(source, {
      ...(opts.stagePackage === undefined
        ? {}
        : { stagePackage: opts.stagePackage }),
    });
    return reportInstall(opts, write, {
      installed: outcome.installed,
      path: outcome.path,
      entry: outcome.entry,
      apiVersion: outcome.apiVersion,
      contributes: outcome.contributes,
      source: outcome.source,
      origin: outcome.origin,
      ...(outcome.package === undefined ? {} : { package: outcome.package }),
    });
  } catch (err) {
    write(`  ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 1, payload: { error: "install failed" } };
  }
}

/** Projects one install result in the requested format. */
function reportInstall(
  opts: PluginCommandOptions,
  write: (line: string) => void,
  payload: Record<string, unknown>,
): PluginCommandResult {
  if (opts.json === true) {
    write(JSON.stringify(payload));
    return { exitCode: 0, payload };
  }
  const id = String(payload.installed);
  write("");
  write(`  Installed plugin ${id}`);
  write(`    path:        ${String(payload.path)}`);
  write(`    api version: ${String(payload.apiVersion)}`);
  write(`    contributes: ${(payload.contributes as string[]).join(", ")}`);
  write(
    `    source:      ${String(payload.source)} (${String(payload.origin)})`,
  );
  write(`    trust:       granted (${pluginTrustPath()})`);
  write("");
  return { exitCode: 0, payload };
}

/** Projects the discovered plugins, their trust state, and their enablement. */
function listPlugins(
  opts: PluginCommandOptions,
  write: (line: string) => void,
): PluginCommandResult {
  const workDir = (opts.workDir ?? nodeRuntime.cwd()).trim();
  // Side-effect free: listing never creates the user's global settings file.
  const settings = loadSettingsFor(workDir);
  const discovery = discoverPlugins({ workDir, settings });
  // The built-in layer comes first, exactly as the Core projects it: these are
  // the capabilities this build actually runs, so a list that omitted them
  // described a plugin system nobody was using (proposal §6.4 item 1).
  const builtinRows = builtinPlugins(settings).map((builtin) => ({
    id: builtin.id,
    source: "builtin" as const,
    path: "",
    apiVersion: BUILTIN_PLUGIN_API_VERSION,
    contributes: [...builtin.contributes],
    trusted: true,
    enabled: builtin.enabled,
    reason: builtin.reason,
  }));
  const rows = [
    ...builtinRows,
    ...discovery.plugins.map((plugin) => ({
      id: plugin.id,
      source: plugin.source,
      path: plugin.dir,
      apiVersion: plugin.manifest.apiVersion,
      contributes: plugin.manifest.contributes,
      trusted: isPluginTrusted(plugin.id),
      enabled: true,
      reason: "",
    })),
  ];
  const payload = { plugins: rows, issues: discovery.issues };
  if (opts.json === true) {
    write(JSON.stringify(payload));
    return { exitCode: 0, payload };
  }
  write("");
  write("  OpenSAC Plugins");
  write("  ---------------");
  const packages = rows.filter((row) => row.source !== "builtin");
  if (packages.length === 0) {
    write("    (no plugin packages discovered)");
  }
  for (const row of packages) {
    write(
      `    ${row.id}  [${row.source}]  api ${row.apiVersion}  ${
        row.trusted ? "trusted" : "not trusted"
      }`,
    );
    write(`      path: ${row.path}`);
  }
  write("");
  write("  Built-in capabilities");
  write("  --------------------");
  for (const row of builtinRows) {
    write(
      `    ${row.id}  ${row.enabled ? "enabled " : "disabled"}  (${
        row.contributes.join(", ") || "—"
      })`,
    );
    write(`      ${row.reason}`);
  }
  for (const issue of discovery.issues) {
    write(
      `    [skip] ${issue.id || "<unnamed>"} (${issue.source}): ${issue.reason}`,
    );
  }
  write("");
  write(`  Trust record: ${pluginTrustPath()}`);
  write("");
  return { exitCode: 0, payload };
}

/** Removes one installed plugin package and drops its trust. */
function removePlugin(
  opts: PluginCommandOptions,
  write: (line: string) => void,
): PluginCommandResult {
  const id = (opts.argument ?? "").trim();
  if (id === "" || id.includes("/") || id.includes("..")) {
    write("  usage: opensac plugin remove <plugin-id>");
    return { exitCode: 2, payload: { error: "plugin id is required" } };
  }
  try {
    const outcome = removeInstalledPlugin(id);
    const payload = {
      removed: outcome.removed,
      removedPackage: outcome.removedPackage,
      wasTrusted: outcome.wasTrusted,
    };
    if (opts.json === true) {
      write(JSON.stringify(payload));
      return { exitCode: 0, payload };
    }
    write("");
    write(`  Removed plugin ${id}`);
    write(
      `    package: ${
        outcome.removedPackage ? outcome.path : "(not installed globally)"
      }`,
    );
    write(
      `    trust:   ${outcome.wasTrusted ? "revoked" : "(was not trusted)"}`,
    );
    write("");
    return { exitCode: 0, payload };
  } catch (err) {
    write(`  ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 1, payload: { error: "remove failed" } };
  }
}
