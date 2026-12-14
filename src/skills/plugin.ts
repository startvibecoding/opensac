// Built-in skills capability metadata.
//
// Skill discovery, validation, overrides, and prompt assembly remain owned by
// `src/skills/`; this module is the single plugin identity projected by the
// management surfaces.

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
