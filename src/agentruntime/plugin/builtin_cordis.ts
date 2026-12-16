// The compiled-in plugins as standard dsh Cordis plugin modules.
//
// Every built-in capability exports `name`, `inject`, and `apply(ctx)`, so the
// one PluginHost mounts it exactly like an out-of-repo Cordis package. These
// components are not plugin *packages*: they are compiled into the bundle and
// remain trusted by construction, so they are mounted directly rather than
// discovered from disk. The management projection in `./builtin.ts` stays the
// separate pure table for `opensac plugin list`.

import type { Plugin } from "@deepseek-ai/cordis";
import * as providerPlugin from "../../provider/builtin_plugin.ts";
import * as contextFilesPlugin from "../../contextfiles/plugin.ts";
import * as compactionPlugin from "../../context/compaction_plugin.ts";
import * as coreToolsPlugin from "../../tools/core_tools_plugin.ts";
import * as planPlugin from "../../tools/plan.ts";
import * as browserPlugin from "../../browser/plugin.ts";
import * as imageGenerationPlugin from "../../tools/image_generation.ts";
import * as webToolsPlugin from "../../web/plugin.ts";
import * as artifactPlugin from "../artifact_plugin.ts";
import * as cronPlugin from "../../cron/plugin.ts";
import * as skillsPlugin from "../../skills/plugin.ts";

/** One compiled-in Cordis plugin component, in Runtime install order. */
export interface BuiltinCordisComponent {
  id: string;
  component: Plugin;
}

/** Every compiled-in Cordis plugin, in the order the Runtime installs them. */
export const BUILTIN_CORDIS_COMPONENTS: readonly BuiltinCordisComponent[] = [
  { id: providerPlugin.name, component: providerPlugin as unknown as Plugin },
  {
    id: contextFilesPlugin.name,
    component: contextFilesPlugin as unknown as Plugin,
  },
  {
    id: compactionPlugin.name,
    component: compactionPlugin as unknown as Plugin,
  },
  { id: coreToolsPlugin.name, component: coreToolsPlugin as unknown as Plugin },
  { id: planPlugin.name, component: planPlugin as unknown as Plugin },
  { id: webToolsPlugin.name, component: webToolsPlugin as unknown as Plugin },
  { id: browserPlugin.name, component: browserPlugin as unknown as Plugin },
  {
    id: imageGenerationPlugin.name,
    component: imageGenerationPlugin as unknown as Plugin,
  },
  { id: artifactPlugin.name, component: artifactPlugin as unknown as Plugin },
  { id: cronPlugin.name, component: cronPlugin as unknown as Plugin },
  { id: skillsPlugin.name, component: skillsPlugin as unknown as Plugin },
];
