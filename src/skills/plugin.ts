// Built-in skills capability metadata.
//
// Skill discovery, validation, overrides, and prompt assembly remain owned by
// `src/skills/`; this module is the single plugin identity projected by the
// management surfaces and exposes the standard dsh Cordis plugin entrypoint.

import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in skills capability. */
export const SKILLS_PLUGIN_ID = "builtin:skills";

/** Management projection of the compiled-in skills capability. */
export const SKILLS_PLUGIN = {
  id: SKILLS_PLUGIN_ID,
  contributes: ["skills"] as const,
  enabled: true,
  reason:
    "always installed (built-in skill guides; Core sessions also install skill_ref)",
} as const;

export const name = SKILLS_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the skills capability metadata as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: SKILLS_PLUGIN_ID,
      contributes: ["skills"],
      reason: SKILLS_PLUGIN.reason,
    }),
  );
}
