// Example: an out-of-repo Cordis plugin for OpenSAC.
//
// A plugin is an ordinary Cordis module. OpenSAC mounts it on its PluginHost,
// waits for the declared `inject` service, and removes every contribution when
// the plugin unloads. This file imports only the public plugin SDK.
//
// To try it, copy this module into a plugin package and mount it with:
//
//   import plugin from "./plugin_example.ts";
//   await host.use(plugin);
//   await host.ready();

import type { Context } from "../sdk/plugin/mod.ts";
import {
  CONTRIBUTED_RANK,
  HOOK_CHAIN_BEFORE_CALL,
  type HookNode,
} from "../sdk/plugin/mod.ts";

// Cordis will not run apply() until `opensacHooks` is provided by OpenSAC.
export const inject = ["opensacHooks"];

interface ToolCallContext {
  toolName: string;
}

interface ToolCallDecision {
  block: boolean;
  reason?: string;
}

// A hook node runs before each tool call. It tightens decisions only; it cannot
// relax sandbox, allow rules, or the kernel policy fence.
const auditNode: HookNode<ToolCallContext, ToolCallDecision> = {
  id: "example:audit-tool-call",
  rank: CONTRIBUTED_RANK,
  run: (ctx) => {
    if (ctx.toolName === "dangerous_tool") {
      return { block: true, reason: "example plugin blocks this tool" };
    }
    return undefined;
  },
};

export function apply(ctx: Context): void {
  // ctx.effect() makes the contribution reversibly owned by this plugin fiber.
  ctx.effect(() =>
    ctx.opensacHooks.contribute(HOOK_CHAIN_BEFORE_CALL, auditNode),
  );
}
