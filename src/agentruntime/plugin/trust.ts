// The plugin trust record.
//
// Installing a plugin is granting it trust (proposal §6.5): out-of-repo code
// runs in-process, so the host loads a discovered plugin only when its id is
// recorded here. The record lives beside the rest of the user's configuration
// (`<configDir>/plugins/allow.json`) and is written only by the explicit
// `opensac plugin install`/`remove` commands — never implicitly by discovery.
//
// Built-ins are compiled into the bundle and trusted by construction, so they
// never appear here.

import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { configDir } from "../../config/settings.ts";
import type { PluginSource } from "../../../sdk/plugin/types.ts";

/** The trust record schema version. */
export const PLUGIN_TRUST_VERSION = 1;

/** One trusted plugin entry. */
export interface PluginTrustEntry {
  /** Where the trusted copy was installed from. */
  source: PluginSource;
  /** ISO timestamp of the trust grant. */
  grantedAt: string;
  /** Optional package specifier the install came from. */
  spec?: string;
}

/** The on-disk trust record. */
export interface PluginTrustRecord {
  version: number;
  plugins: Record<string, PluginTrustEntry>;
}

/** The absolute path of the trust record. */
export function pluginTrustPath(): string {
  return join(configDir(), "plugins", "allow.json");
}

/** The absolute path of the directory holding installed plugin packages. */
export function pluginInstallDir(): string {
  return join(configDir(), "plugins");
}

/** Reads the trust record; a missing or unreadable file means "none". */
export function readPluginTrust(): PluginTrustRecord {
  let text: string;
  try {
    text = nodeRuntime.readTextFileSync(pluginTrustPath());
  } catch (err) {
    if (err instanceof nodeRuntime.errors.NotFound) return emptyTrust();
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object") return emptyTrust();
    const record = parsed as Record<string, unknown>;
    const plugins = record["plugins"];
    if (plugins === null || typeof plugins !== "object") return emptyTrust();
    const entries: Record<string, PluginTrustEntry> = {};
    for (const [id, value] of Object.entries(
      plugins as Record<string, unknown>,
    )) {
      if (value === null || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const source = entry["source"];
      const grantedAt = entry["grantedAt"];
      if (typeof source !== "string" || typeof grantedAt !== "string") continue;
      const trusted: PluginTrustEntry = {
        source: source as PluginSource,
        grantedAt,
      };
      if (typeof entry["spec"] === "string")
        trusted.spec = entry["spec"] as string;
      entries[id] = trusted;
    }
    return { version: PLUGIN_TRUST_VERSION, plugins: entries };
  } catch {
    // A corrupt trust record denies everything rather than trusting everything.
    return emptyTrust();
  }
}

/** Reports whether one plugin id is trusted. */
export function isPluginTrusted(pluginId: string): boolean {
  return readPluginTrust().plugins[pluginId] !== undefined;
}

/** Records trust for one plugin id (idempotent). */
export function trustPlugin(
  pluginId: string,
  source: PluginSource,
  spec = "",
): PluginTrustRecord {
  const record = readPluginTrust();
  record.plugins[pluginId] = {
    source,
    grantedAt: new Date().toISOString(),
    ...(spec === "" ? {} : { spec }),
  };
  writePluginTrust(record);
  return record;
}

/** Removes trust for one plugin id (idempotent). */
export function untrustPlugin(pluginId: string): PluginTrustRecord {
  const record = readPluginTrust();
  delete record.plugins[pluginId];
  writePluginTrust(record);
  return record;
}

/** Writes the trust record, creating the directory when needed. */
export function writePluginTrust(record: PluginTrustRecord): void {
  const dir = pluginInstallDir();
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    pluginTrustPath(),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

function emptyTrust(): PluginTrustRecord {
  return { version: PLUGIN_TRUST_VERSION, plugins: {} };
}
