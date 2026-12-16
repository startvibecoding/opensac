// Plugin discovery: where plugin packages come from, and in what order their
// declarations overlay each other (proposal §6.4).
//
// Sources, lowest precedence first:
//   1. builtin  — compiled into the bundle, registered by `src/bootstrap`
//                (not discovered from disk; trusted by construction);
//   2. global   — `<configDir>/plugins/<id>/`;
//   3. project  — `<workDir>/.opensac/plugins/<id>/`;
//   4. declared — `settings.json` `plugins` entries, which may point at an
//                out-of-tree package path and may enable/disable a discovered
//                plugin.
//
// The later layer can only override the earlier layer's *enablement*: it never
// produces a code fork, and a declaration without a package on disk is skipped.
// Discovery is an availability concern — an unreadable or malformed package is
// reported and skipped, never fatal to the host.

import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { type PluginSettingsEntry, configDir } from "../../config/settings.ts";
import { expandHome } from "../../platform/platform.ts";
import type {
  PluginManifest,
  PluginSource,
} from "../../../sdk/plugin/types.ts";
import { manifestFromPackageJson } from "./manifest.ts";
import {
  readCordisPackage,
  type CordisPluginComponent,
} from "./cordis_package.ts";
import {
  inspectDshClientPackage,
  type DshClientInspection,
} from "./dsh_client.ts";

/** One discovered plugin package, before trust and loading. */
export interface DiscoveredPlugin {
  id: string;
  dir: string;
  entry: string;
  manifest: PluginManifest;
  source: PluginSource;
  /** Standard Cordis package components; undefined for `opensac` packages. */
  cordisComponents?: CordisPluginComponent[];
  /** DSH WebUI client-half metadata when package.json declares `dsh.client`. */
  dshClient?: DshClientInspection;
}

/** A discovery problem: the package was skipped, and why. */
export interface PluginDiscoveryIssue {
  id: string;
  source: PluginSource;
  reason: string;
}

/** The outcome of one discovery sweep. */
export interface PluginDiscoveryResult {
  plugins: DiscoveredPlugin[];
  issues: PluginDiscoveryIssue[];
}

/** The inputs a discovery sweep needs. */
export interface PluginDiscoveryInput {
  /** Working directory whose `.opensac/plugins` is scanned. */
  workDir?: string;
  /** The effective settings document (its `plugins` array is the last layer). */
  settings?: { plugins?: PluginSettingsEntry[] };
}

/** The global plugin directory (`<configDir>/plugins`). */
export function globalPluginDir(): string {
  return join(configDir(), "plugins");
}

/** The project plugin directory of one working directory. */
export function projectPluginDir(workDir: string): string {
  return join(workDir, ".opensac", "plugins");
}

/**
 * Discovers every loadable plugin package for one host start.
 *
 * Directory-derived sources come first, then the settings declarations, so a
 * declaration can disable a discovered plugin (`enabled: false`) or point at a
 * package that lives outside both directories. A declaration with neither a
 * `path` nor a discovered package is an issue, not a crash.
 */
export function discoverPlugins(
  input: PluginDiscoveryInput,
): PluginDiscoveryResult {
  const issues: PluginDiscoveryIssue[] = [];
  const found = new Map<string, DiscoveredPlugin>();
  const disabled = new Set<string>();

  const workDir = (input.workDir ?? "").trim();
  if (workDir !== "") {
    collectDirectory(projectPluginDir(workDir), "project", found, issues);
  }
  collectDirectory(globalPluginDir(), "global", found, issues);

  for (const entry of input.settings?.plugins ?? []) {
    const id = (entry?.id ?? "").trim();
    if (id === "") {
      issues.push({
        id: "",
        source: "declared",
        reason: "declaration without id",
      });
      continue;
    }
    if (entry.enabled === false) {
      // An explicit disable removes a discovered plugin and blocks a later
      // declaration of the same id from re-enabling it.
      found.delete(id);
      disabled.add(id);
      continue;
    }
    const existing = found.get(id);
    if (existing !== undefined && entry.path === undefined) {
      // Already discovered from a directory; the declaration only confirms it.
      continue;
    }
    if (entry.path === undefined) {
      issues.push({
        id,
        source: "declared",
        reason: "declared plugin has no path and no discovered package",
      });
      continue;
    }
    const dir = expandHome(entry.path);
    const discovered = readPackage(dir, "declared");
    if (discovered === undefined) {
      issues.push({
        id,
        source: "declared",
        reason: `declared path has no readable plugin manifest: ${dir}`,
      });
      continue;
    }
    if (discovered.id !== id) {
      issues.push({
        id,
        source: "declared",
        reason: `manifest id ${discovered.id} does not match declared id ${id}`,
      });
      continue;
    }
    if (disabled.has(id)) continue;
    found.set(id, discovered);
  }

  return { plugins: [...found.values()], issues };
}

/** Reads one plugin package directory, or undefined when it is not one. */
export function readPackage(
  dir: string,
  source: PluginSource,
): DiscoveredPlugin | undefined {
  let text: string;
  try {
    text = nodeRuntime.readTextFileSync(join(dir, "package.json"));
  } catch (err) {
    if (err instanceof nodeRuntime.errors.NotFound) return undefined;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`plugin package ${dir}: package.json is not valid JSON`);
  }
  const dshClient = inspectDshClientPackage(dir, parsed);
  const manifest = manifestFromPackageJson(parsed);
  if (manifest !== undefined) {
    return {
      id: manifest.id,
      dir,
      entry: join(dir, manifest.entry),
      manifest,
      source,
      ...(dshClient === undefined ? {} : { dshClient }),
    };
  }
  const cordis = readCordisPackage(dir, parsed);
  if (cordis === undefined) return undefined;
  return {
    id: cordis.id,
    dir,
    entry: cordis.entry,
    manifest: cordis.manifest,
    source,
    cordisComponents: cordis.components,
    ...(dshClient === undefined ? {} : { dshClient }),
  };
}

/** Scans one plugin directory, skipping unreadable or non-plugin entries. */
function collectDirectory(
  root: string,
  source: PluginSource,
  found: Map<string, DiscoveredPlugin>,
  issues: PluginDiscoveryIssue[],
): void {
  let names: string[];
  try {
    names = [...nodeRuntime.readDirSync(root)].map((entry) => entry.name);
  } catch {
    // A missing plugin directory is the normal case for most users.
    return;
  }
  for (const name of names.sort()) {
    const dir = join(root, name);
    let discovered: DiscoveredPlugin | undefined;
    try {
      const info = nodeRuntime.statSync(dir);
      // The install directory also holds the trust record (`allow.json`) and
      // any future bookkeeping file; only directories are plugin packages.
      if (!info.isDirectory) continue;
      discovered = readPackage(dir, source);
    } catch (err) {
      issues.push({
        id: name,
        source,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (discovered === undefined) continue;
    if (found.has(discovered.id)) {
      // The later source wins: a project plugin overrides a global one with the
      // same id instead of both loading.
      issues.push({
        id: discovered.id,
        source,
        reason: `duplicate plugin id ${discovered.id}; keeping the higher-precedence copy`,
      });
      continue;
    }
    found.set(discovered.id, discovered);
  }
}
