// Manifest parsing and API-version negotiation for out-of-repo plugins.
//
// The manifest is declarative only (proposal §6.4): it states identity, entry,
// API version, and which seams the plugin contributes to. It never carries
// code, patch trees, or overlay instructions. Everything here is pure
// validation so a malformed manifest fails at load time with a readable reason
// instead of surfacing later as a broken contribution.

import {
  PLUGIN_API_MIN_VERSION,
  PLUGIN_API_VERSION,
  type PluginContributionKind,
  type PluginHookPoint,
  type PluginManifest,
  type PluginSource,
} from "../../../sdk/plugin/types.ts";

/** Raised when a manifest is malformed or incompatible. */
export class PluginManifestError extends Error {
  readonly pluginId: string;

  constructor(pluginId: string, message: string) {
    super(`plugin ${pluginId === "" ? "<unknown>" : pluginId}: ${message}`);
    this.name = "PluginManifestError";
    this.pluginId = pluginId;
  }
}

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

const CONTRIBUTION_KINDS: readonly PluginContributionKind[] = [
  "tools",
  "hooks",
  "events",
  "cordis",
  "appearance",
];

const HOOK_POINTS: readonly PluginHookPoint[] = [
  "beforeToolCall",
  "beforeToolExecute",
];

/** Parses and validates one manifest. Throws {@link PluginManifestError}. */
export function parsePluginManifest(raw: unknown): PluginManifest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PluginManifestError("", "manifest must be an object");
  }
  const value = raw as Record<string, unknown>;
  const id = readString(value, "id");
  if (!PLUGIN_ID_PATTERN.test(id)) {
    throw new PluginManifestError(
      id,
      "id must be lowercase and start with a letter or digit (a-z, 0-9, '.', '_', '-')",
    );
  }
  const entry = readString(value, "entry");
  if (entry === "" || entry.startsWith("/") || entry.includes("..")) {
    throw new PluginManifestError(
      id,
      "entry must be a package-relative path without '..'",
    );
  }
  const apiVersion = value["apiVersion"];
  if (
    typeof apiVersion !== "number" ||
    !Number.isInteger(apiVersion) ||
    apiVersion < 1
  ) {
    throw new PluginManifestError(id, "apiVersion must be a positive integer");
  }
  const contributes = value["contributes"];
  if (!Array.isArray(contributes) || contributes.length === 0) {
    throw new PluginManifestError(id, "contributes must be a non-empty array");
  }
  const kinds: PluginContributionKind[] = [];
  for (const kind of contributes) {
    if (
      typeof kind !== "string" ||
      !CONTRIBUTION_KINDS.includes(kind as never)
    ) {
      throw new PluginManifestError(
        id,
        `unknown contribution kind ${JSON.stringify(kind)}; expected ${CONTRIBUTION_KINDS.join(", ")}`,
      );
    }
    if (!kinds.includes(kind as PluginContributionKind)) {
      kinds.push(kind as PluginContributionKind);
    }
  }
  const manifest: PluginManifest = {
    id,
    entry,
    apiVersion,
    contributes: kinds,
  };
  const hooks = value["hooks"];
  if (hooks !== undefined) {
    if (!Array.isArray(hooks) || hooks.length === 0) {
      throw new PluginManifestError(id, "hooks must be a non-empty array");
    }
    const points: PluginHookPoint[] = [];
    for (const point of hooks) {
      if (typeof point !== "string" || !HOOK_POINTS.includes(point as never)) {
        throw new PluginManifestError(
          id,
          `unknown hook point ${JSON.stringify(point)}; expected ${HOOK_POINTS.join(", ")}`,
        );
      }
      if (!points.includes(point as PluginHookPoint)) {
        points.push(point as PluginHookPoint);
      }
    }
    manifest.hooks = points;
  }
  if (kinds.includes("hooks") && (manifest.hooks ?? []).length === 0) {
    throw new PluginManifestError(
      id,
      "a plugin that contributes hooks must declare its hook points",
    );
  }
  const engines = value["engines"];
  if (engines !== undefined) {
    if (
      engines === null ||
      typeof engines !== "object" ||
      Array.isArray(engines)
    ) {
      throw new PluginManifestError(id, "engines must be an object");
    }
    const entries: Record<string, string> = {};
    for (const [engine, range] of Object.entries(
      engines as Record<string, unknown>,
    )) {
      if (typeof range !== "string") {
        throw new PluginManifestError(
          id,
          `engines.${engine} must be a version range string`,
        );
      }
      entries[engine] = range;
    }
    manifest.engines = entries;
  }
  return manifest;
}

/**
 * Reads the `opensac` manifest field out of a parsed `package.json`. Returns
 * undefined when the package declares no plugin manifest.
 */
export function manifestFromPackageJson(
  raw: unknown,
): PluginManifest | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const field = (raw as Record<string, unknown>)["opensac"];
  if (field === undefined || field === null) return undefined;
  return parsePluginManifest(field);
}

/** Reports whether the host can load a manifest at its declared API version. */
export function apiVersionSupported(manifest: PluginManifest): boolean {
  return (
    manifest.apiVersion >= PLUGIN_API_MIN_VERSION &&
    manifest.apiVersion <= PLUGIN_API_VERSION
  );
}

/** A human-readable compatibility error, or undefined when compatible. */
export function apiVersionMismatch(
  manifest: PluginManifest,
): string | undefined {
  if (apiVersionSupported(manifest)) return undefined;
  return `plugin needs apiVersion ${manifest.apiVersion}; this host supports ${PLUGIN_API_MIN_VERSION}..${PLUGIN_API_VERSION}`;
}

/** Validates one discovered plugin package before it is imported. */
export interface PluginPackage {
  id: string;
  /** Absolute path of the plugin package directory. */
  dir: string;
  /** Absolute path of the entry module inside the package. */
  entry: string;
  manifest: PluginManifest;
  source: PluginSource;
}

function readString(value: Record<string, unknown>, key: string): string {
  const raw = value[key];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new PluginManifestError("", `${key} must be a non-empty string`);
  }
  return raw.trim();
}
