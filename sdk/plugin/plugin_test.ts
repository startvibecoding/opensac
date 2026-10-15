// Public SDK surface check for `opensac/sdk/plugin` (proposal §6.6: the export
// surface is snapshotted before every release, and a breaking change must go
// through a proposal).

import { assertEquals } from "../../src/compat/assert.ts";
import {
  PLUGIN_API_MIN_VERSION,
  PLUGIN_API_VERSION,
  type PluginContext,
  type PluginHookNode,
  type PluginManifest,
  type PluginModule,
  type PluginToolContribution,
} from "./types.ts";
import { test } from "#testing";

test("plugin SDK exposes a narrow, versioned contract", () => {
  assertEquals(PLUGIN_API_VERSION, 1);
  assertEquals(PLUGIN_API_MIN_VERSION, 1);
});

test("a plugin manifest and module type-check against the contract", () => {
  const manifest: PluginManifest = {
    id: "acme.search",
    entry: "./dist/plugin.js",
    apiVersion: PLUGIN_API_VERSION,
    contributes: ["tools", "hooks", "events"],
    hooks: ["beforeToolCall"],
  };
  const contribution: PluginToolContribution = {
    id: "search",
    tools: () => [
      {
        name: () => "web_search",
        description: () => "Search the web",
        parameters: () =>
          new TextEncoder().encode(
            JSON.stringify({ type: "object", properties: {} }),
          ),
        execute: async () => ({ text: "ok" }),
      },
    ],
  };
  const node: PluginHookNode = {
    id: "audit",
    run: () => undefined,
  };
  const module: PluginModule = {
    register: (context: PluginContext) => {
      context.tools.contribute(contribution);
      context.hooks.contribute("beforeToolCall", node);
      const unsubscribe = context.events.subscribe(() => {});
      unsubscribe();
    },
  };
  assertEquals(typeof module.register, "function");
  assertEquals(manifest.contributes.length, 3);
});
