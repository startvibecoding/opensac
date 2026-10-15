// The template plugin: every seam of the public contract in one file.
//
// Copy this directory, rename the package and the manifest id, and replace the
// tool body. It deliberately uses only `opensac/sdk/plugin` types — which are
// erased at run time, so the plugin has no runtime dependency on the host at
// all — and only the three seams the manifest declares.

import type {
  ExternalTool,
  PluginBlockResult,
  PluginContext,
  PluginToolCallContext,
} from "opensac/sdk/plugin";

/** The tool this template contributes. Replace the body; keep the shape. */
const echoTool: ExternalTool = {
  name: () => "template_echo",
  description: () => "Echo one string back, unchanged.",
  parameters: () =>
    new TextEncoder().encode(
      JSON.stringify({
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      }),
    ),
  execute: async (params) => {
    const text = typeof params["text"] === "string" ? params["text"] : "";
    return { text };
  },
};

/** One interception node: it may only tighten, never relax. */
const auditNode = {
  id: "audit",
  run: (ctx: PluginToolCallContext): PluginBlockResult | undefined => {
    // Returning `undefined` allows the call; returning `{ block: true, reason }`
    // blocks it. Kernel policy (source policy, ownership fence) always runs
    // first, so a plugin can never relax a decision.
    void ctx;
    return undefined;
  },
};

/** Registers the plugin's contributions. */
export function register(ctx: PluginContext): void {
  ctx.tools.contribute({ id: "echo", tools: () => [echoTool] });
  ctx.hooks.contribute("beforeToolCall", auditNode);
  // Observers are read-only: they may render, count, or audit, never rewrite.
  ctx.events.subscribe(() => {});
}
