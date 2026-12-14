// The plugin module loader.
//
// This is the only production place allowed to dynamically import a module
// whose specifier is computed at run time (proposal §6.7 rule 2, enforced by
// `src/architecture`): every other dynamic import in this repository uses a
// literal specifier so the bundle's dependency graph stays reviewable.
//
// Loading is an availability concern, never an ownership concern (the same
// reliability rule the rest of the Runtime follows): a plugin that fails to
// import, throws while registering, or registers something the host rejects is
// skipped and recorded, and the host keeps running.

import type { Plugin } from "@deepseek-ai/cordis";
import type { PluginModule } from "../../../sdk/plugin/types.ts";
import { pathToFileURL } from "../../compat/path.ts";
import { type PluginPackage } from "./manifest.ts";

/** Raised when a plugin's entry module does not export a usable `register`. */
export class PluginModuleError extends Error {
  constructor(pluginId: string, message: string) {
    super(`plugin ${pluginId}: ${message}`);
    this.name = "PluginModuleError";
  }
}

/** Converts an absolute entry path into a file URL for `import()`. */
export function pluginEntryUrl(entry: string): string {
  // `pathToFileURL` keeps Windows drive letters and spaces intact; a hand-built
  // `file://` string silently breaks on both.
  return pathToFileURL(entry).href;
}

/**
 * Imports one plugin entry module and validates its shape. The specifier is a
 * computed file URL, which is why this module (and only this module) is
 * allowlisted for non-literal dynamic imports.
 */
export async function importPluginModule(
  pkg: PluginPackage,
): Promise<PluginModule> {
  let loaded: unknown;
  try {
    loaded = await import(pluginEntryUrl(pkg.entry));
  } catch (err) {
    throw new PluginModuleError(pkg.id, `import failed: ${errorText(err)}`);
  }
  return validatePluginModule(pkg.id, loaded);
}

/**
 * Imports one standard Cordis plugin entry (function/class plugin or object
 * plugin with `apply`). Module namespaces are supported directly, matching the
 * dsh loader's `unwrapExports` behavior.
 */
export async function importCordisPluginModule(
  pluginId: string,
  entry: string,
): Promise<Plugin> {
  let loaded: unknown;
  try {
    loaded = await import(pluginEntryUrl(entry));
  } catch (err) {
    throw new PluginModuleError(pluginId, `import failed: ${errorText(err)}`);
  }
  return validateCordisPluginModule(pluginId, loaded);
}

/** Validates and unwraps a standard Cordis plugin module export. */
export function validateCordisPluginModule(
  pluginId: string,
  loaded: unknown,
): Plugin {
  if (loaded === null || typeof loaded !== "object") {
    throw new PluginModuleError(
      pluginId,
      "entry module does not export a Cordis plugin",
    );
  }
  const record = loaded as Record<string, unknown>;
  const candidates: unknown[] = [record["default"], record];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    if (isCordisPlugin(candidate)) return candidate as Plugin;
  }
  throw new PluginModuleError(
    pluginId,
    "entry module does not export a Cordis plugin (apply, function, or Service class)",
  );
}

function isCordisPlugin(value: unknown): boolean {
  if (typeof value === "function") return true;
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>)["apply"] === "function"
  );
}

/** Accepts `register` as a named export or on the default export. */
export function validatePluginModule(
  pluginId: string,
  loaded: unknown,
): PluginModule {
  if (loaded === null || typeof loaded !== "object") {
    throw new PluginModuleError(pluginId, "entry module exports no object");
  }
  const record = loaded as Record<string, unknown>;
  const candidate =
    typeof record["register"] === "function"
      ? record
      : isRecord(record["default"]) &&
          typeof (record["default"] as Record<string, unknown>)["register"] ===
            "function"
        ? (record["default"] as Record<string, unknown>)
        : undefined;
  if (candidate === undefined || typeof candidate["register"] !== "function") {
    throw new PluginModuleError(
      pluginId,
      "entry module must export register(context)",
    );
  }
  return { register: candidate["register"] as PluginModule["register"] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
