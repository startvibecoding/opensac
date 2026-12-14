// Built-in artifact capability metadata.
//
// Artifact intake, storage, replay, expiry, and delivery remain Runtime-owned in
// `src/agentruntime/artifact.ts`; this module only gives that compiled-in
// capability one stable plugin identity for management projections.

/** Stable id of the compiled-in artifact capability. */
export const ARTIFACT_PLUGIN_ID = "builtin:artifact";

/** Management projection of the compiled-in artifact capability. */
export const ARTIFACT_PLUGIN = {
  id: ARTIFACT_PLUGIN_ID,
  contributes: ["artifacts"] as const,
  reason: "session capability artifact (settings.json enableArtifact)",
} as const;
