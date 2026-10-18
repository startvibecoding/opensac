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

import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { loadSettingsFor } from "../config/settings.ts";
import {
  discoverPlugins,
  globalPluginDir,
  type DiscoveredPlugin,
  readPackage,
} from "../agentruntime/plugin/discovery.ts";
import {
  builtinPlugins,
  BUILTIN_PLUGIN_API_VERSION,
} from "../agentruntime/plugin/builtin.ts";
import {
  looksLikeNpmSpec,
  stagePackageFromNpm,
  type StagedPluginPackage,
} from "../agentruntime/plugin/npm_source.ts";
import {
  isPluginTrusted,
  pluginTrustPath,
  trustPlugin,
  untrustPlugin,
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
  // A path that exists on disk is a local package; anything else is offered to
  // npm, so one command covers both distribution channels (proposal §8).
  if (looksLikeNpmSpec(source, pathExists, isDirectory)) {
    return installFromNpm(opts, write, source);
  }
  return installFromDirectory(opts, write, source);
}

/** Installs one local plugin package and grants it trust. */
function installFromDirectory(
  opts: PluginCommandOptions,
  write: (line: string) => void,
  source: string,
): PluginCommandResult {
  let discovered: DiscoveredPlugin | undefined;
  try {
    discovered = readPackage(source, "declared");
  } catch (err) {
    write(`  ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 1, payload: { error: "unreadable package" } };
  }
  if (discovered === undefined) {
    write(`  ${source} is not an OpenSAC plugin package (no opensac manifest)`);
    return { exitCode: 1, payload: { error: "not a plugin package" } };
  }
  const target = join(globalPluginDir(), discovered.id);
  try {
    copyDirectory(source, target);
    trustPlugin(discovered.id, "global", source);
  } catch (err) {
    write(
      `  install failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { exitCode: 1, payload: { error: "install failed" } };
  }
  return reportInstall(opts, write, {
    installed: discovered.id,
    path: target,
    entry: discovered.entry,
    apiVersion: discovered.manifest.apiVersion,
    contributes: discovered.manifest.contributes,
    source: "directory",
    origin: source,
  });
}

/**
 * Installs one npm spec through the user's package manager.
 *
 * The package is staged in a private prefix, validated against the plugin
 * manifest, and only then copied into the global plugin directory and trusted.
 * Install scripts never run, so installing a plugin cannot execute code.
 */
function installFromNpm(
  opts: PluginCommandOptions,
  write: (line: string) => void,
  spec: string,
): PluginCommandResult {
  const stage = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-npm-" });
  try {
    const staged = (opts.stagePackage ?? stagePackageFromNpm)(spec, stage);
    let discovered: DiscoveredPlugin | undefined;
    try {
      discovered = readPackage(staged.dir, "global");
    } catch (err) {
      write(`  ${err instanceof Error ? err.message : String(err)}`);
      return { exitCode: 1, payload: { error: "unreadable package" } };
    }
    if (discovered === undefined) {
      write(`  ${spec} is not an OpenSAC plugin package (no opensac manifest)`);
      return { exitCode: 1, payload: { error: "not a plugin package" } };
    }
    const target = join(globalPluginDir(), discovered.id);
    try {
      // The copy happens while the staging directory still exists; it is
      // removed as soon as this block leaves, successfully or not.
      copyDirectory(staged.dir, target);
      trustPlugin(discovered.id, "global", spec);
    } catch (err) {
      write(
        `  install failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { exitCode: 1, payload: { error: "install failed" } };
    }
    return reportInstall(opts, write, {
      installed: discovered.id,
      path: target,
      entry: discovered.entry,
      apiVersion: discovered.manifest.apiVersion,
      contributes: discovered.manifest.contributes,
      source: "npm",
      origin: spec,
      package: staged.packageName,
    });
  } catch (err) {
    write(`  ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 1, payload: { error: "npm install failed" } };
  } finally {
    nodeRuntime.removeSync(stage, { recursive: true });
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

/** Reports whether one path exists on disk. */
function pathExists(path: string): boolean {
  try {
    nodeRuntime.statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Reports whether one existing path is a directory (a local package). */
function isDirectory(path: string): boolean {
  try {
    return nodeRuntime.statSync(path).isDirectory;
  } catch {
    return false;
  }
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
  // Only the global install directory is removable: a project or declared
  // package belongs to the user's tree and is never deleted for them.
  const target = join(globalPluginDir(), id);
  let removedPackage = false;
  try {
    nodeRuntime.removeSync(target, { recursive: true });
    removedPackage = true;
  } catch (err) {
    if (!(err instanceof nodeRuntime.errors.NotFound)) {
      const reason = err instanceof Error ? err.message : String(err);
      write(`  remove failed: ${reason}`);
      return { exitCode: 1, payload: { error: "remove failed" } };
    }
  }
  const wasTrusted = isPluginTrusted(id);
  untrustPlugin(id);
  const payload = { removed: id, removedPackage, wasTrusted };
  if (opts.json === true) {
    write(JSON.stringify(payload));
    return { exitCode: 0, payload };
  }
  write("");
  write(`  Removed plugin ${id}`);
  write(`    package: ${removedPackage ? target : "(not installed globally)"}`);
  write(`    trust:   ${wasTrusted ? "revoked" : "(was not trusted)"}`);
  write("");
  return { exitCode: 0, payload };
}

/** Recursively copies one directory tree, creating parents as needed. */
function copyDirectory(from: string, to: string): void {
  const info = nodeRuntime.statSync(from);
  if (!info.isDirectory) {
    throw new Error(`${from} is not a directory`);
  }
  nodeRuntime.mkdirSync(to, { recursive: true });
  for (const entry of nodeRuntime.readDirSync(from)) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    const stat = nodeRuntime.statSync(source);
    if (stat.isDirectory) {
      copyDirectory(source, target);
      continue;
    }
    nodeRuntime.copyFileSync(source, target);
  }
}
