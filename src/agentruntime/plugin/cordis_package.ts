// Standard Cordis plugin package discovery (the dsh ecosystem contract).
//
// OpenSAC's own `opensac` manifest remains the typed contribution contract, but
// the dsh Cordis ecosystem publishes plain Cordis plugin packages: their
// `package.json` declares a normal entry (`main`/`exports`) and optionally a
// `dsh` bundle manifest whose `cordis.patch.yml` inserts the plugin rows with
// `id`/`name`/`config`. Those packages are ordinary Cordis plugins exporting
// `name`, `inject`, `Config`, and `apply(ctx, config)` (or a Service class).
//
// This module turns one such package into the same internal discovery shape the
// loader already uses, without importing or executing any package code. Dynamic
// `!!js` expressions in patch config are rejected rather than evaluated: a
// plugin's composition file is untrusted input to this host.

import { parseDocument } from "yaml";
import {
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "../../../sdk/plugin/types.ts";
import { basename, isAbsolute, join, relative } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { parsePluginManifest } from "./manifest.ts";

/** One Cordis plugin component declared by a package. */
export interface CordisPluginComponent {
  /** Stable component id from the patch row (or the package name). */
  id: string;
  /** Absolute path to the component entry module. */
  entry: string;
  /** Static config passed to `ctx.plugin(component, config)`. */
  config?: unknown;
}

/** The parsed plugin metadata of one standard Cordis package. */
export interface CordisPackageInfo {
  id: string;
  entry: string;
  manifest: PluginManifest;
  components: CordisPluginComponent[];
}

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Normalizes a package/row id into the plugin-id alphabet. */
export function normalizePluginId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const sanitized = trimmed
    .replace(/^@/, "")
    .replace(/\//g, ".")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "");
  return sanitized === "" ? "cordis-plugin" : sanitized;
}

/**
 * Reads one standard Cordis plugin package. Returns undefined when the package
 * is not a Cordis package (no `dsh` manifest, no Cordis dependency hint, and no
 * Cordis metadata field); a package that claims to be one but has an invalid
 * patch/entry throws, so discovery reports it as an issue.
 */
export function readCordisPackage(
  dir: string,
  parsed: unknown,
): CordisPackageInfo | undefined {
  if (!isRecord(parsed)) return undefined;
  const packageName =
    typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
  const dsh = isRecord(parsed["dsh"]) ? parsed["dsh"] : undefined;
  const hasCordisHint =
    dsh !== undefined ||
    parsed["cordis"] !== undefined ||
    hasCordisDependency(parsed);
  if (!hasCordisHint) return undefined;

  const patchRel = dshPatchPath(dsh);
  const patchRows = patchRel === undefined ? [] : readPatchRows(dir, patchRel);
  const matching = patchRows.filter((row) =>
    matchesPackageRow(row, packageName),
  );

  const components: CordisPluginComponent[] = [];
  for (const row of matching) {
    const component = componentFromRow(row, dir, parsed, packageName);
    if (component === undefined) continue;
    if (components.some((entry) => entry.id === component.id)) {
      throw new Error(
        `plugin package ${dir}: duplicate Cordis component id ${component.id}`,
      );
    }
    components.push(component);
  }
  if (components.length === 0 && matching.length > 0) {
    throw new Error(
      `plugin package ${dir}: every matching Cordis patch entry is disabled`,
    );
  }
  if (components.length === 0) {
    // A plain Cordis package (timer, loader, a community plugin without a
    // bundle patch) mounts its root entry as one component.
    const id = normalizePluginId(packageName || basename(dir));
    components.push({
      id,
      entry: resolvePackageEntry(dir, parsed, undefined),
    });
  }
  const primary = components[0];
  if (primary === undefined) {
    throw new Error(`plugin package ${dir}: no Cordis plugin component found`);
  }
  const relativeEntry = relative(dir, primary.entry);
  if (
    relativeEntry === "" ||
    relativeEntry.startsWith("..") ||
    isAbsolute(relativeEntry)
  ) {
    throw new Error(
      `plugin package ${dir}: entry must stay inside the package directory`,
    );
  }
  const manifest = parsePluginManifest({
    id: primary.id,
    entry: relativeEntry,
    apiVersion: PLUGIN_API_VERSION,
    contributes: ["cordis"],
  });
  return {
    id: manifest.id,
    entry: primary.entry,
    manifest,
    components,
  };
}

function hasCordisDependency(parsed: Record<string, unknown>): boolean {
  for (const field of [
    "dependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const deps = parsed[field];
    if (!isRecord(deps)) continue;
    if (
      deps["@deepseek-ai/cordis"] !== undefined ||
      deps["cordis"] !== undefined
    ) {
      return true;
    }
  }
  return false;
}

function dshPatchPath(
  dsh: Record<string, unknown> | undefined,
): string | undefined {
  if (dsh === undefined) return undefined;
  const bundle = isRecord(dsh["bundle"]) ? dsh["bundle"] : undefined;
  const patch = bundle?.["patch"];
  if (typeof patch === "string" && patch.trim() !== "") return patch.trim();
  const direct = dsh["patch"];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  return undefined;
}

function readPatchRows(
  dir: string,
  patchRel: string,
): Array<Record<string, unknown>> {
  const patchPath = join(dir, patchRel);
  let text: string;
  try {
    text = nodeRuntime.readTextFileSync(patchPath);
  } catch (err) {
    throw new Error(
      `plugin package ${dir}: cannot read dsh bundle patch ${patchRel}: ${errorText(err)}`,
    );
  }
  let value: unknown;
  try {
    const doc = parseDocument(text, {
      customTags: [
        {
          tag: "tag:yaml.org,2002:js",
          resolve: (expression: string) => ({ __jsExpr: expression }),
        },
      ],
    });
    if (doc.errors.length > 0) {
      throw new Error(doc.errors[0]?.message ?? "invalid YAML");
    }
    value = doc.toJS();
  } catch (err) {
    throw new Error(
      `plugin package ${dir}: invalid Cordis patch ${patchRel}: ${errorText(err)}`,
    );
  }
  const rows: Array<Record<string, unknown>> = [];
  const operations = Array.isArray(value) ? value : [value];
  for (const operation of operations) {
    if (!isRecord(operation)) continue;
    const inserted = operation["insert"];
    if (Array.isArray(inserted)) {
      for (const row of inserted) {
        if (isRecord(row)) rows.push(row);
      }
      continue;
    }
    if (typeof operation["name"] === "string") rows.push(operation);
  }
  return rows;
}

function matchesPackageRow(
  row: Record<string, unknown>,
  packageName: string,
): boolean {
  const name = row["name"];
  if (typeof name !== "string" || packageName === "") return false;
  return name === packageName || name.startsWith(`${packageName}/`);
}

function componentFromRow(
  row: Record<string, unknown>,
  dir: string,
  parsed: Record<string, unknown>,
  packageName: string,
): CordisPluginComponent | undefined {
  if (row["disabled"] === true) return undefined;
  const name = typeof row["name"] === "string" ? row["name"] : packageName;
  const subpath =
    name === packageName
      ? undefined
      : name.startsWith(`${packageName}/`)
        ? `./${name.slice(packageName.length + 1)}`
        : undefined;
  const rowId =
    typeof row["id"] === "string" && row["id"].trim() !== ""
      ? row["id"].trim()
      : `${packageName}${subpath === undefined ? "" : subpath.slice(2)}`;
  const id = PLUGIN_ID_PATTERN.test(rowId)
    ? rowId
    : normalizePluginId(rowId === "" ? packageName : rowId);
  const rawConfig = row["config"];
  let config: unknown;
  if (rawConfig !== undefined) {
    assertStaticConfig(rawConfig, id);
    config = rawConfig;
  }
  const entry = resolvePackageEntry(dir, parsed, subpath);
  return {
    id,
    entry,
    ...(config === undefined ? {} : { config }),
  };
}

function assertStaticConfig(value: unknown, componentId: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertStaticConfig(item, componentId);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value["__jsExpr"] === "string") {
    throw new Error(
      `plugin component ${componentId}: dynamic !!js config expressions are not supported`,
    );
  }
  for (const item of Object.values(value))
    assertStaticConfig(item, componentId);
}

function resolvePackageEntry(
  dir: string,
  parsed: Record<string, unknown>,
  subpath: string | undefined,
): string {
  const exportsField = parsed["exports"];
  let target: string | undefined;
  if (subpath !== undefined) {
    const key = subpath.startsWith("./") ? subpath : `./${subpath}`;
    if (isRecord(exportsField)) {
      target = resolveExportTarget(exportsField[key]);
    }
    if (target === undefined) {
      target = key.slice(2);
    }
  } else {
    if (typeof exportsField === "string") {
      target = exportsField;
    } else if (isRecord(exportsField)) {
      target =
        resolveExportTarget(exportsField["."]) ??
        resolveExportTarget(exportsField);
    }
    if (target === undefined && typeof parsed["main"] === "string") {
      target = parsed["main"];
    }
    if (target === undefined) target = "index.js";
  }
  const relativeTarget = target.replace(/^\.\//, "");
  const absolute = join(dir, relativeTarget);
  try {
    const info = nodeRuntime.statSync(absolute);
    if (!info.isFile) throw new Error("not a file");
  } catch {
    throw new Error(
      `plugin package ${dir}: entry ${relativeTarget} does not exist`,
    );
  }
  return absolute;
}

function resolveExportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = resolveExportTarget(item);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const condition of ["import", "node", "default", "require"]) {
    if (!(condition in value)) continue;
    const resolved = resolveExportTarget(value[condition]);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
