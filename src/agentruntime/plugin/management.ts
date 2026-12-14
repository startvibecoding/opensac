// Shared plugin package management (P2/P3).
//
// The CLI (`opensac plugin install|remove`) and the Core management surface
// (`manage.plugins.install|remove|set`) both land here, so installation,
// removal, trust writes, and settings declarations have exactly one owner.
// `list` stays a side-effect-free projection and never imports a package.

import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  loadGlobalSettingsSparse,
  saveGlobalSettingsPatch,
} from "../../config/settings.ts";
import {
  globalPluginDir,
  readPackage,
  type DiscoveredPlugin,
} from "./discovery.ts";
import {
  looksLikeNpmSpec,
  stagePackageFromNpm,
  type StagedPluginPackage,
} from "./npm_source.ts";
import { isPluginTrusted, trustPlugin, untrustPlugin } from "./trust.ts";

/** Options for installing one plugin package. */
export interface PluginInstallOptions {
  /**
   * Injectable npm staging step. Tests supply a package without touching the
   * network or the user's package manager; production uses the real one.
   */
  stagePackage?: (spec: string, stageDir: string) => StagedPluginPackage;
}

/** The outcome of one plugin package install. */
export interface PluginInstallResult {
  installed: string;
  path: string;
  entry: string;
  apiVersion: number;
  contributes: string[];
  source: "directory" | "npm";
  origin: string;
  package?: string;
}

/** The outcome of removing one installed plugin package. */
export interface PluginRemoveResult {
  removed: string;
  path: string;
  removedPackage: boolean;
  wasTrusted: boolean;
}

/** One requested enablement change for a plugin declaration. */
export interface PluginEnabledUpdate {
  id: string;
  enabled: boolean;
}

/**
 * Installs one plugin package from a local directory or npm spec, copies it
 * into the global plugin directory, and grants trust. Validation happens
 * before anything is copied or trusted.
 */
export function installPluginPackage(
  source: string,
  options: PluginInstallOptions = {},
): PluginInstallResult {
  const trimmed = source.trim();
  if (trimmed === "") {
    throw new Error("package path is required");
  }
  if (looksLikeNpmSpec(trimmed, pathExists, isDirectory)) {
    return installFromNpm(trimmed, options);
  }
  return installFromDirectory(trimmed);
}

function installFromDirectory(source: string): PluginInstallResult {
  const discovered = readPackage(source, "declared");
  if (discovered === undefined) {
    throw new Error(
      `${source} is not an OpenSAC plugin package (no opensac manifest)`,
    );
  }
  const target = join(globalPluginDir(), discovered.id);
  copyDirectory(source, target);
  trustPlugin(discovered.id, "global", source);
  return installResult(discovered, target, "directory", source);
}

function installFromNpm(
  spec: string,
  options: PluginInstallOptions,
): PluginInstallResult {
  const stage = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-npm-" });
  try {
    const staged = (options.stagePackage ?? stagePackageFromNpm)(spec, stage);
    const discovered = readPackage(staged.dir, "global");
    if (discovered === undefined) {
      throw new Error(
        `${spec} is not an OpenSAC plugin package (no opensac manifest)`,
      );
    }
    const target = join(globalPluginDir(), discovered.id);
    copyDirectory(staged.dir, target);
    copyStagedDependencies(stage, staged.packageName, target);
    trustPlugin(discovered.id, "global", spec);
    return {
      ...installResult(discovered, target, "npm", spec),
      package: staged.packageName,
    };
  } finally {
    nodeRuntime.removeSync(stage, { recursive: true });
  }
}

function installResult(
  discovered: DiscoveredPlugin,
  target: string,
  source: "directory" | "npm",
  origin: string,
): PluginInstallResult {
  return {
    installed: discovered.id,
    path: target,
    entry: discovered.entry,
    apiVersion: discovered.manifest.apiVersion,
    contributes: [...discovered.manifest.contributes],
    source,
    origin,
  };
}

/**
 * Removes one installed global plugin package and revokes its trust. A
 * project/declared package is never deleted for the user; only a global copy
 * is removed, while trust is always revoked for the id.
 */
export function removeInstalledPlugin(idValue: string): PluginRemoveResult {
  const id = idValue.trim();
  if (id === "" || id.includes("/") || id.includes("..")) {
    throw new Error("plugin id is required");
  }
  const target = join(globalPluginDir(), id);
  let removedPackage = false;
  try {
    nodeRuntime.removeSync(target, { recursive: true });
    removedPackage = true;
  } catch (err) {
    if (!(err instanceof nodeRuntime.errors.NotFound)) {
      throw new Error(
        `remove failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const wasTrusted = isPluginTrusted(id);
  untrustPlugin(id);
  return { removed: id, path: target, removedPackage, wasTrusted };
}

/**
 * Applies sparse enable/disable declarations to the global settings `plugins`
 * array. Enabling a plugin that was only disabled by a bare declaration
 * removes that declaration; disabling preserves any declared `path`/`api`.
 */
export function setPluginEnabledEntries(
  updates: ReadonlyArray<PluginEnabledUpdate>,
): void {
  if (updates.length === 0) return;
  const sparse = loadGlobalSettingsSparse();
  const entries = (sparse.plugins ?? []).map((entry) => ({ ...entry }));
  for (const update of updates) {
    const id = update.id.trim();
    if (id === "") throw new Error("plugin id is required");
    if (id.startsWith("builtin:")) {
      throw new Error(
        `plugin ${JSON.stringify(id)} is a built-in capability and cannot be toggled here`,
      );
    }
    const index = entries.findIndex((entry) => entry.id === id);
    if (index >= 0) {
      const entry = entries[index];
      if (update.enabled) {
        if (
          entry.enabled === false &&
          entry.path === undefined &&
          entry.api === undefined
        ) {
          entries.splice(index, 1);
        } else {
          entries[index] = { ...entry, enabled: true };
        }
      } else {
        entries[index] = { ...entry, enabled: false };
      }
    } else if (!update.enabled) {
      entries.push({ id, enabled: false });
    }
  }
  saveGlobalSettingsPatch({ plugins: entries.length > 0 ? entries : null });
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

/**
 * Copies the runtime dependency tree installed beside an npm-staged package
 * into the plugin directory's own `node_modules`, so a real package with
 * runtime dependencies can be imported after installation. The package itself
 * is already copied as the plugin root.
 */
function copyStagedDependencies(
  stageDir: string,
  packageName: string,
  target: string,
): void {
  const sourceRoot = join(stageDir, "node_modules");
  const targetRoot = join(target, "node_modules");
  let entries: ReturnType<typeof nodeRuntime.readDirSync>;
  try {
    entries = nodeRuntime.readDirSync(sourceRoot);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      entry.name === ".bin" ||
      entry.name === ".package-lock.json" ||
      entry.name === packageName
    ) {
      continue;
    }
    const source = join(sourceRoot, entry.name);
    let isDirectory = false;
    try {
      isDirectory = nodeRuntime.statSync(source).isDirectory;
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    if (entry.name.startsWith("@")) {
      const scopeSource = source;
      const scopeTarget = join(targetRoot, entry.name);
      for (const child of nodeRuntime.readDirSync(scopeSource)) {
        if (`${entry.name}/${child.name}` === packageName) continue;
        const childSource = join(scopeSource, child.name);
        let childIsDirectory = false;
        try {
          childIsDirectory = nodeRuntime.statSync(childSource).isDirectory;
        } catch {
          continue;
        }
        if (!childIsDirectory) continue;
        copyDirectory(childSource, join(scopeTarget, child.name));
      }
      continue;
    }
    copyDirectory(source, join(targetRoot, entry.name));
  }
}
