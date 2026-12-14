// Built-in core tools plugin metadata and standard dsh Cordis plugin module.
//
// The default tool set (read/ls/grep/find/write/edit/insert/bash/jobs/kill) is
// installed by the Runtime's registry builder; this module owns its stable
// plugin identity and exposes the standard Cordis entrypoint used by the one
// PluginHost. Plan, skills, browser, and image generation contribute separately
// through their own built-in plugin modules.

import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in core tool set. */
export const CORE_TOOLS_PLUGIN_ID = "builtin:core-tools";

/** Management projection of the compiled-in core tool set. */
export const CORE_TOOLS_PLUGIN = {
  id: CORE_TOOLS_PLUGIN_ID,
  contributes: ["tools"] as const,
  enabled: true,
} as const;

export const name = CORE_TOOLS_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the core-tools capability metadata as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: CORE_TOOLS_PLUGIN_ID,
      contributes: ["tools"],
      reason:
        "always installed (read, ls, grep, find, write, edit, insert, bash, jobs, kill)",
    }),
  );
}
