// Standard dsh Cordis plugin metadata for the compiled-in cron capability.
import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in scheduling capability. */
export const CRON_PLUGIN_ID = "builtin:cron";

/** Management projection of the compiled-in cron capability. */
export const CRON_PLUGIN = {
  id: CRON_PLUGIN_ID,
  contributes: ["cron"] as const,
  enabled: true,
  reason: "always installed (Runtime-owned scheduler and cron management)",
} as const;

export const name = CRON_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the cron capability metadata as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: CRON_PLUGIN_ID,
      contributes: ["cron"],
      reason: CRON_PLUGIN.reason,
    }),
  );
}
