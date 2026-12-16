// The built-in plugin layer: the capabilities compiled into the bundle.
//
// `discoverPlugins` only walks disk, so the "builtin" source documented in
// proposal §6.4 item 1 had no projection at all: `opensac plugin list` and the
// WebUI plugin panel showed third-party packages and nothing else, even though
// the built-ins are the ones every session actually runs. This module is that
// missing layer's single owner.
//
// Two rules it exists to keep:
//
//   1. **No invented state.** Every row's `enabled` comes from the same
//      `settings.json` reader the Runtime itself consults (`isPlanToolEnabled`,
//      `isImageGenerationEnabled`, ...) or from a resident session's capability
//      snapshot — never from a second, list-only default. A capability this
//      build does not install is simply absent from the table.
//   2. **Same door.** Each row names the seam the capability registers through.
//      `builtin:browser`, `builtin:plan-tool`, and `builtin:image-generation`
//      literally use their contribution ids, so the list and the registry
//      cannot drift: a built-in that stops going through the contribution door
//      disappears from this projection too.
//
// Built-ins are trusted by construction (they are compiled in, not imported
// from a user path), so `trusted` is always true and there is no trust grant to
// revoke. They are also not packages: `path` is empty and `apiVersion` is the
// SDK version they were compiled against, not a manifest field.

import {
  isArtifactEnabled,
  isCompactionEnabled,
  isImageGenerationEnabled,
  isPlanToolEnabled,
  type Settings,
} from "../../config/settings.ts";
import { BROWSER_PLUGIN } from "../../browser/plugin.ts";
import { CRON_PLUGIN } from "../../cron/plugin.ts";
import { CONTEXT_FILES_PLUGIN } from "../../contextfiles/plugin.ts";
import { COMPACTION_PLUGIN } from "../../context/compaction_plugin.ts";
import { ARTIFACT_PLUGIN } from "../artifact_plugin.ts";
import { IMAGE_GENERATION_PLUGIN } from "../../tools/image_generation.ts";
import { WEB_TOOLS_PLUGIN } from "../../web/plugin.ts";
import { isWebSearchEnabled } from "../../config/settings.ts";
import { PLAN_PLUGIN } from "../../tools/plan.ts";
import { CORE_TOOLS_PLUGIN_ID } from "../../tools/core_tools_plugin.ts";
import { SKILLS_PLUGIN } from "../../skills/plugin.ts";
import { PLUGIN_API_VERSION } from "../../../sdk/plugin/types.ts";
import { BUILTIN_PROVIDER_PLUGIN } from "../../provider/builtin_plugin.ts";

/** One built-in capability as the management surface projects it. */
export interface BuiltinPluginDescriptor {
  /** Stable id, matching the contribution id where one exists. */
  id: string;
  /**
   * The seams this built-in contributes through. `providers`, `cron`,
   * `artifacts`, `skills`, and `context` are built-in-only: the third-party
   * package API remains tools/hooks/events.
   */
  contributes: ReadonlyArray<
    | "tools"
    | "hooks"
    | "events"
    | "providers"
    | "cron"
    | "artifacts"
    | "skills"
    | "context"
    | "compaction"
  >;
  /** Whether the capability is enabled for this host (settings/capability). */
  enabled: boolean;
  /** Which setting (or host fact) decided `enabled`, for the management copy. */
  reason: string;
}

/** The tool names the default registry installs (the core tool set). */
export const CORE_TOOL_NAMES = [
  "read",
  "ls",
  "grep",
  "find",
  "plan",
  "write",
  "edit",
  "insert",
  "bash",
  "jobs",
  "kill",
] as const;

/**
 * The core set without the plan tool, which has its own row. `builtin_test`
 * pins this against a real default registry so the two cannot drift.
 */
const CORE_TOOL_NAMES_WITHOUT_PLAN = CORE_TOOL_NAMES.filter(
  (name) => name !== "plan",
);

/**
 * The built-in capabilities of this build, in the order the Runtime installs
 * them. `capabilities` carries facts a settings document cannot answer: the
 * browser and artifact capabilities are reported by resident sessions, so a
 * live session's snapshot wins over the settings fallback.
 */
export function builtinPlugins(
  settings: Settings | undefined,
  state: {
    /** Per-capability enablement observed from resident sessions. */
    capabilities?: Readonly<Record<string, boolean>>;
  } = {},
): BuiltinPluginDescriptor[] {
  const capability = (id: string, fallback: boolean): boolean =>
    state.capabilities?.[id] ?? fallback;
  const rows: BuiltinPluginDescriptor[] = [
    {
      id: BUILTIN_PROVIDER_PLUGIN.id,
      contributes: [...BUILTIN_PROVIDER_PLUGIN.contributes],
      enabled: BUILTIN_PROVIDER_PLUGIN.enabled,
      reason: BUILTIN_PROVIDER_PLUGIN.reason,
    },
    {
      id: CONTEXT_FILES_PLUGIN.id,
      contributes: [...CONTEXT_FILES_PLUGIN.contributes],
      enabled:
        settings === undefined ? true : settings.contextFiles?.enabled === true,
      reason: CONTEXT_FILES_PLUGIN.reason,
    },
    {
      id: COMPACTION_PLUGIN.id,
      contributes: [...COMPACTION_PLUGIN.contributes],
      enabled: settings === undefined ? true : isCompactionEnabled(settings),
      reason: COMPACTION_PLUGIN.reason,
    },
    {
      id: CORE_TOOLS_PLUGIN_ID,
      contributes: ["tools"],
      // The default registry (read/ls/grep/find/write/edit/insert/bash/jobs/
      // kill) is unconditional for every session this build starts.
      enabled: true,
      reason: `always installed (${CORE_TOOL_NAMES_WITHOUT_PLAN.join(", ")})`,
    },
    {
      id: PLAN_PLUGIN.id,
      contributes: [...PLAN_PLUGIN.contributes],
      enabled: settings === undefined ? true : isPlanToolEnabled(settings),
      reason: PLAN_PLUGIN.reason,
    },
    {
      id: BROWSER_PLUGIN.id,
      contributes: [...BROWSER_PLUGIN.contributes],
      // A session capability, not a settings field: the Core host starts with
      // it off and a client may turn it on per session.
      enabled: capability("browser", false),
      reason: BROWSER_PLUGIN.reason,
    },
    {
      id: WEB_TOOLS_PLUGIN.id,
      contributes: [...WEB_TOOLS_PLUGIN.contributes],
      enabled: settings !== undefined && isWebSearchEnabled(settings),
      reason: WEB_TOOLS_PLUGIN.reason,
    },
    {
      id: IMAGE_GENERATION_PLUGIN.id,
      contributes: [...IMAGE_GENERATION_PLUGIN.contributes],
      enabled: settings !== undefined && isImageGenerationEnabled(settings),
      reason: IMAGE_GENERATION_PLUGIN.reason,
    },
    {
      id: ARTIFACT_PLUGIN.id,
      contributes: [...ARTIFACT_PLUGIN.contributes],
      // A resident session reports the capability it actually runs with; the
      // settings document is the fallback when no session has answered.
      enabled: capability(
        "artifact",
        settings !== undefined && isArtifactEnabled(settings),
      ),
      reason: ARTIFACT_PLUGIN.reason,
    },
    {
      id: CRON_PLUGIN.id,
      contributes: [...CRON_PLUGIN.contributes],
      enabled: CRON_PLUGIN.enabled,
      reason: CRON_PLUGIN.reason,
    },
    {
      id: SKILLS_PLUGIN.id,
      contributes: [...SKILLS_PLUGIN.contributes],
      // The skill registry always exists: built-in skills ship in the bundle and
      // a Core session's registry installs the `skill_ref` tool beside them.
      enabled: SKILLS_PLUGIN.enabled,
      reason: SKILLS_PLUGIN.reason,
    },
  ];
  return rows;
}

/** The SDK version every compiled-in capability was built against. */
export const BUILTIN_PLUGIN_API_VERSION = PLUGIN_API_VERSION;
