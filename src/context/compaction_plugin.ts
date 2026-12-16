// Built-in compression plugin.
//
// Compression remains Runtime/Agent-Core owned (the loop, planner, checkpoint
// tool, and session persistence are kernel behavior). This module gives that
// compiled-in capability one stable plugin identity, mounts as an ordinary dsh
// Cordis plugin on the one PluginHost, and contributes its policy resolver
// through the reversible `opensacCapabilities` door.
//
// It is enabled by default; `settings.json` `compaction.enabled: false` is the
// explicit opt-out, matching the Runtime's settings reader.

import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";
import {
  BUILTIN_COMPACTION_CONTRIBUTION,
  COMPACTION_PLUGIN_ID,
} from "./compaction_contribution.ts";

export { COMPACTION_PLUGIN_ID };

/** Management projection of the compiled-in compression capability. */
export const COMPACTION_PLUGIN = {
  id: COMPACTION_PLUGIN_ID,
  contributes: ["compaction"] as const,
  reason: "settings.json compaction.enabled",
} as const;

export const name = COMPACTION_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the compression capability as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: COMPACTION_PLUGIN_ID,
      contributes: ["compaction"],
      reason: COMPACTION_PLUGIN.reason,
      compactionContributions: () => [BUILTIN_COMPACTION_CONTRIBUTION],
    }),
  );
}
