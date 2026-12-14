// Built-in artifact capability metadata.
//
// Artifact intake, storage, replay, expiry, and delivery remain Runtime-owned in
// `src/agentruntime/artifact.ts`; this module gives that compiled-in capability
// one stable plugin identity and the standard dsh Cordis plugin entrypoint.

import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in artifact capability. */
export const ARTIFACT_PLUGIN_ID = "builtin:artifact";

/** Management projection of the compiled-in artifact capability. */
export const ARTIFACT_PLUGIN = {
  id: ARTIFACT_PLUGIN_ID,
  contributes: ["artifacts"] as const,
  reason: "session capability artifact (settings.json enableArtifact)",
} as const;

export const name = ARTIFACT_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the artifact capability metadata as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: ARTIFACT_PLUGIN_ID,
      contributes: ["artifacts"],
      reason: ARTIFACT_PLUGIN.reason,
    }),
  );
}
