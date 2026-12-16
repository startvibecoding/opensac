// DSH WebUI client-half inspection (the `dsh.client` manifest contract).
//
// A dsh WebUI plugin is the browser half of a standard package: package.json
// declares `dsh.client` (`platform: "web"`, optional `inject`/`external`) and
// exposes a built lazy-CJS factory at `exports["./client"]`. OpenSAC never
// imports this code in the Core process: inspection only validates metadata and
// resolves the bundle inside the package directory. The WebUI asks the Core for
// that bundle for trusted, enabled packages and evaluates it in the browser
// sandbox through the same lazy-CJS module loader shape dsh uses.
//
// A malformed declaration is a compatibility diagnostic, never a discovery
// crash: a package that only ships a host half still works as a Cordis package.

import { isAbsolute, join, relative } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";

/** Maximum accepted size of one `./client` bundle. */
export const DSH_CLIENT_MAX_BUNDLE_BYTES = 8 * 1024 * 1024;

/** One package's inspected `dsh.client` declaration. */
export interface DshClientInspection {
  /** True when package.json has a `dsh.client` field. */
  readonly declared: boolean;
  /** Declared platform string (empty when malformed). */
  readonly platform: string;
  /** Package name used as the lazy-CJS module id. */
  readonly packageName: string;
  /** Package-relative path of the client bundle (empty when unavailable). */
  readonly entry: string;
  /** True when the `./client` bundle exists inside the package directory. */
  readonly available: boolean;
  /** Informational package dependency edges declared by dsh.client.inject. */
  readonly inject: string[];
  /** Additional baseline module-table requests declared by dsh.client.external. */
  readonly external: string[];
  /** Why the client half is unavailable; empty when available. */
  readonly reason: string;
}

/** Loads one validated client bundle without ever leaving the package root. */
export interface DshClientBundle {
  readonly code: string;
  readonly bytes: number;
}

/**
 * Inspects `dsh.client` from one parsed package.json. Returns undefined when
 * the package does not declare a client half at all.
 */
export function inspectDshClientPackage(
  dir: string,
  parsed: unknown,
): DshClientInspection | undefined {
  if (!isRecord(parsed)) return undefined;
  const dsh = isRecord(parsed["dsh"]) ? parsed["dsh"] : undefined;
  if (dsh === undefined || dsh["client"] === undefined) return undefined;
  const packageName =
    typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
  const client = dsh["client"];
  if (!isRecord(client)) {
    return unavailable(packageName, "", "dsh.client must be an object");
  }
  const platform =
    typeof client["platform"] === "string" ? client["platform"].trim() : "";
  if (platform === "") {
    return unavailable(
      packageName,
      "",
      "dsh.client.platform must be a non-empty string",
    );
  }
  const inject = optionalStringArray(client["inject"]);
  if (inject === undefined) {
    return unavailable(
      packageName,
      platform,
      "dsh.client.inject must be an array of strings",
    );
  }
  const external = optionalStringArray(client["external"]);
  if (external === undefined) {
    return unavailable(
      packageName,
      platform,
      "dsh.client.external must be an array of strings",
    );
  }
  if (platform !== "web") {
    return {
      declared: true,
      platform,
      packageName,
      entry: "",
      available: false,
      inject,
      external,
      reason: `dsh.client platform ${JSON.stringify(platform)} is not supported by the WebUI (only "web")`,
    };
  }
  const spec = clientExportSpec(parsed["exports"]);
  if (spec === undefined) {
    return {
      declared: true,
      platform,
      packageName,
      entry: "",
      available: false,
      inject,
      external,
      reason: 'declares dsh.client but exports no "./client" bundle',
    };
  }
  const rel = packageRelative(spec);
  if (rel === undefined) {
    return {
      declared: true,
      platform,
      packageName,
      entry: "",
      available: false,
      inject,
      external,
      reason: `dsh.client bundle path ${JSON.stringify(spec)} must stay package-relative`,
    };
  }
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = nodeRuntime.realPathSync(dir);
    realFile = nodeRuntime.realPathSync(join(dir, rel));
  } catch {
    return {
      declared: true,
      platform,
      packageName,
      entry: rel,
      available: false,
      inject,
      external,
      reason: `dsh.client bundle ${JSON.stringify(spec)} does not exist inside the package`,
    };
  }
  const contained = relative(realRoot, realFile);
  if (contained === "" || contained.startsWith("..") || isAbsolute(contained)) {
    return {
      declared: true,
      platform,
      packageName,
      entry: rel,
      available: false,
      inject,
      external,
      reason: `dsh.client bundle ${JSON.stringify(spec)} escapes the package directory`,
    };
  }
  try {
    const info = nodeRuntime.statSync(realFile);
    if (!info.isFile) {
      return {
        declared: true,
        platform,
        packageName,
        entry: rel,
        available: false,
        inject,
        external,
        reason: `dsh.client bundle ${JSON.stringify(spec)} is not a regular file`,
      };
    }
    if ((info.size ?? 0) > DSH_CLIENT_MAX_BUNDLE_BYTES) {
      return {
        declared: true,
        platform,
        packageName,
        entry: rel,
        available: false,
        inject,
        external,
        reason: `dsh.client bundle exceeds the ${DSH_CLIENT_MAX_BUNDLE_BYTES} byte limit`,
      };
    }
  } catch {
    return {
      declared: true,
      platform,
      packageName,
      entry: rel,
      available: false,
      inject,
      external,
      reason: `dsh.client bundle ${JSON.stringify(spec)} cannot be read`,
    };
  }
  return {
    declared: true,
    platform,
    packageName,
    entry: rel,
    available: true,
    inject,
    external,
    reason: "",
  };
}

/** Reads one validated bundle, re-checking containment and the size cap. */
export function readDshClientBundle(
  dir: string,
  inspection: DshClientInspection,
): DshClientBundle {
  if (
    !inspection.declared ||
    !inspection.available ||
    inspection.entry === ""
  ) {
    throw new Error(
      inspection.reason === ""
        ? "plugin has no available WebUI client bundle"
        : `plugin WebUI client bundle is unavailable: ${inspection.reason}`,
    );
  }
  const rel = packageRelative(inspection.entry);
  if (rel === undefined) {
    throw new Error(
      `dsh.client bundle ${JSON.stringify(inspection.entry)} must stay package-relative`,
    );
  }
  const realRoot = nodeRuntime.realPathSync(dir);
  const realFile = nodeRuntime.realPathSync(join(dir, rel));
  const contained = relative(realRoot, realFile);
  if (contained === "" || contained.startsWith("..") || isAbsolute(contained)) {
    throw new Error("dsh.client bundle escapes the package directory");
  }
  const info = nodeRuntime.statSync(realFile);
  if (!info.isFile) {
    throw new Error("dsh.client bundle is not a regular file");
  }
  if ((info.size ?? 0) > DSH_CLIENT_MAX_BUNDLE_BYTES) {
    throw new Error(
      `dsh.client bundle exceeds the ${DSH_CLIENT_MAX_BUNDLE_BYTES} byte limit`,
    );
  }
  const code = nodeRuntime.readTextFileSync(realFile);
  if (code.length > DSH_CLIENT_MAX_BUNDLE_BYTES) {
    throw new Error(
      `dsh.client bundle exceeds the ${DSH_CLIENT_MAX_BUNDLE_BYTES} byte limit`,
    );
  }
  return { code, bytes: code.length };
}

function unavailable(
  packageName: string,
  platform: string,
  reason: string,
): DshClientInspection {
  return {
    declared: true,
    platform,
    packageName,
    entry: "",
    available: false,
    inject: [],
    external: [],
    reason,
  };
}

function clientExportSpec(exportsField: unknown): string | undefined {
  if (!isRecord(exportsField)) return undefined;
  return resolveExportTarget(exportsField["./client"]);
}

function resolveExportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const resolved = resolveExportTarget(entry);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const condition of ["import", "browser", "default", "require"]) {
    if (!(condition in value)) continue;
    const resolved = resolveExportTarget(value[condition]);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function packageRelative(spec: string): string | undefined {
  const raw = spec.trim();
  if (
    raw === "" ||
    raw.includes("\u0000") ||
    raw.includes("://") ||
    isAbsolute(raw) ||
    /^[A-Za-z]:[\\/]/.test(raw)
  ) {
    return undefined;
  }
  const parts = raw.split(/[\\/]/);
  if (parts.some((part) => part === "..")) return undefined;
  const normalized = parts
    .filter((part) => part !== "" && part !== ".")
    .join("/");
  return normalized === "" ? undefined : normalized;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  if (!value.every((entry) => typeof entry === "string")) return undefined;
  return value.map((entry) => (entry as string).trim()).filter(Boolean);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
