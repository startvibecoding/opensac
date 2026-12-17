// Built-in WebUI plugins compiled into the WebUI bundle.
//
// Each feature is a separate descriptor mounted through the shared Cordis slot
// runtime as `builtin:webui-<feature>`. The list is the single registration
// owner: `DshPluginRuntime` loads it before any trusted package plugin and the
// plugin inventory renders each status as a built-in WebUI plugin.

import { CRON_WEBUI_PLUGIN } from "./cron.tsx";
import { ENV_WEBUI_PLUGIN } from "./env.tsx";
import { EXPERTS_WEBUI_PLUGIN } from "./experts.tsx";
import { KNOWLEDGE_WEBUI_PLUGIN } from "./knowledge.tsx";
import { MCP_WEBUI_PLUGIN } from "./mcp.tsx";
import { MEMORY_WEBUI_PLUGIN } from "./memory.tsx";
import { PROVIDERS_WEBUI_PLUGIN } from "./providers.tsx";
import { SKILLHUB_WEBUI_PLUGIN } from "./skillhub.tsx";
import { SKILLS_WEBUI_PLUGIN } from "./skills.tsx";
import { STATS_WEBUI_PLUGIN } from "./stats.tsx";
import type { BuiltinWebuiPlugin } from "./types.ts";

export const BUILTIN_WEBUI_PLUGINS: readonly BuiltinWebuiPlugin[] = [
  STATS_WEBUI_PLUGIN,
  CRON_WEBUI_PLUGIN,
  EXPERTS_WEBUI_PLUGIN,
  SKILLS_WEBUI_PLUGIN,
  KNOWLEDGE_WEBUI_PLUGIN,
  SKILLHUB_WEBUI_PLUGIN,
  PROVIDERS_WEBUI_PLUGIN,
  MCP_WEBUI_PLUGIN,
  ENV_WEBUI_PLUGIN,
  MEMORY_WEBUI_PLUGIN,
];
