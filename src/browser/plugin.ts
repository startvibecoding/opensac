// Built-in browser plugin metadata.
//
// The implementation stays in `src/browser/`; this module is the single plugin
// identity and contribution door consumed by the Runtime and the management
// projection. Importing metadata never opens a CDP connection.

import type { RegistryContribution } from "../tools/contribution.ts";
import type { Registry } from "../tools/tool.ts";
import { registerTool, removeTool } from "./tool.ts";

/** Stable id shared by the browser tool contribution and the built-in row. */
export const BROWSER_PLUGIN_ID = "builtin:browser";

/** Management projection of the compiled-in browser capability. */
export const BROWSER_PLUGIN = {
  id: BROWSER_PLUGIN_ID,
  contributes: ["tools"] as const,
  reason: "session capability browser",
} as const;

/**
 * The built-in browser tool as a named registry contribution. The Runtime
 * decides whether the capability is enabled; this object only installs and
 * removes the tool through the one contribution door.
 */
export const BROWSER_TOOL_CONTRIBUTION: RegistryContribution = {
  id: BROWSER_PLUGIN_ID,
  register(registry: Registry): void {
    registerTool(registry);
  },
  release(registry: Registry): void {
    removeTool(registry);
  },
};
