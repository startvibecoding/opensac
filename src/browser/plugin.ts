// Built-in browser plugin metadata.
//
// The implementation stays in `src/browser/`; this module is the single plugin
// identity and contribution door consumed by the Runtime and the management
// projection. Importing metadata never opens a CDP connection.

import type { Context } from "@deepseek-ai/cordis";
import type { RegistryContribution } from "../tools/contribution.ts";
import type { Registry } from "../tools/tool.ts";
import { registerTool, removeTool } from "./tool.ts";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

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

// Standard dsh Cordis plugin module contract.
export const name = BROWSER_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the browser capability as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: BROWSER_PLUGIN_ID,
      contributes: ["tools"],
      reason: BROWSER_PLUGIN.reason,
      registryContributions: () => [BROWSER_TOOL_CONTRIBUTION],
    }),
  );
}
