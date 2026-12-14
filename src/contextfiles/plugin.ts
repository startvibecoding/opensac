// Built-in context-files plugin.
//
// Discovery and loading stay in `src/contextfiles/contextfiles.ts`; this module
// owns the plugin identity and the named contribution the Runtime installs.

import { configDir, type Settings } from "../config/settings.ts";
import { buildContextString, loadContextFiles } from "./contextfiles.ts";
import type { ContextContribution } from "./contribution.ts";
import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in context-files capability. */
export const CONTEXT_FILES_PLUGIN_ID = "builtin:context-files";

/** Management projection of the compiled-in context-files capability. */
export const CONTEXT_FILES_PLUGIN = {
  id: CONTEXT_FILES_PLUGIN_ID,
  contributes: ["context"] as const,
  reason: "settings.json contextFiles.enabled",
} as const;

/** The built-in well-known context-file contribution. */
export const CONTEXT_FILES_CONTRIBUTION: ContextContribution = {
  id: CONTEXT_FILES_PLUGIN_ID,
  build(settings: Settings, workDir: string): string {
    if (!settings.contextFiles?.enabled) return "";
    const result = loadContextFiles(
      workDir,
      configDir(),
      settings.contextFiles.extraFiles ?? null,
    );
    return buildContextString(result);
  },
};

export const name = CONTEXT_FILES_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the context-files capability as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: CONTEXT_FILES_PLUGIN_ID,
      contributes: ["context"],
      reason: CONTEXT_FILES_PLUGIN.reason,
      contextContributions: () => [CONTEXT_FILES_CONTRIBUTION],
    }),
  );
}
