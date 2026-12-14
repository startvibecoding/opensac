// The single built-in provider plugin.
//
// All default provider presets shipped by OpenSAC belong to this one compiled-in
// capability. The settings schema still owns the JSON representation, but the
// plugin projection has one stable id and one enablement decision instead of
// exposing dozens of unrelated provider rows in `opensac plugin list` / WebUI.
//
// Provider adapter plugins remain closed to third parties (proposal §9): this
// module groups the built-in catalog only; it does not add a public provider
// contribution kind or a second provider registry.

import { defaultProviderConfigs } from "../config/provider_defaults.ts";
import { PLUGIN_API_VERSION } from "../../sdk/plugin/types.ts";

/** Stable id of the compiled-in default provider capability. */
export const BUILTIN_PROVIDER_PLUGIN_ID = "builtin:providers";

/** SDK version the compiled-in provider capability was built against. */
export const BUILTIN_PROVIDER_PLUGIN_API_VERSION = PLUGIN_API_VERSION;

/** Every default provider preset covered by the built-in provider plugin. */
export function builtinProviderIds(): string[] {
  return Object.keys(defaultProviderConfigs).sort();
}

/** The management projection of the one built-in provider plugin. */
export const BUILTIN_PROVIDER_PLUGIN = {
  id: BUILTIN_PROVIDER_PLUGIN_ID,
  contributes: ["providers"] as const,
  enabled: true,
  reason: `always installed (${builtinProviderIds().length} default provider presets)`,
} as const;
