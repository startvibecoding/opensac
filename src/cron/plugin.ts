// Built-in cron plugin metadata.
//
// Scheduling remains Runtime-owned: the scheduler in `src/cron/` executes through
// `ExecutionRuntime` canonical Runs. This module is the single plugin identity
// projected by `opensac plugin list`, Core management, and WebUI; it does not
// introduce an adapter timer or a second scheduler.

/** Stable id of the compiled-in scheduling capability. */
export const CRON_PLUGIN_ID = "builtin:cron";

/** Management projection of the compiled-in cron capability. */
export const CRON_PLUGIN = {
  id: CRON_PLUGIN_ID,
  contributes: ["cron"] as const,
  enabled: true,
  reason: "always installed (Runtime-owned scheduler and cron management)",
} as const;
