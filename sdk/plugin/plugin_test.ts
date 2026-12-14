// Public SDK surface checks for `opensac/sdk/plugin`. Two contracts share this
// module root: the Cordis hook service used by the in-process plugin host, and
// the versioned manifest/tool/observer contract used by out-of-repo packages.
// The surface must stay independent of `src/`.

import assert from "node:assert/strict";
import { assertEquals } from "../../src/compat/assert.ts";
import {
  CONTRIBUTED_RANK,
  Context,
  HOOK_CHAIN_AFTER_CALL,
  HOOK_CHAIN_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE,
  KERNEL_RANK,
  OPEN_SAC_HOOKS_SERVICE,
  PLUGIN_API_MIN_VERSION,
  PLUGIN_API_VERSION,
  type HookNode,
  type PluginContext,
  type PluginHookNode,
  type PluginManifest,
  type PluginModule,
  type PluginToolContribution,
} from "./mod.ts";
import { test } from "#testing";

interface TestCtx {
  value: string;
}
interface TestRes {
  block: boolean;
}

test("plugin SDK exports stable chain and service names", () => {
  assert.equal(OPEN_SAC_HOOKS_SERVICE, "opensacHooks");
  assert.equal(HOOK_CHAIN_BEFORE_CALL, "beforeToolCall");
  assert.equal(HOOK_CHAIN_BEFORE_EXECUTE, "beforeToolExecute");
  assert.equal(HOOK_CHAIN_AFTER_CALL, "afterToolCall");
  assert.equal(KERNEL_RANK, 0);
  assert.equal(CONTRIBUTED_RANK, 1000);
});

test("a plugin can provide and look up the namespaced hooks service", () => {
  const ctx = new Context();
  const nodes: HookNode<TestCtx, TestRes>[] = [];
  const service = {
    chain: () => ({
      name: "beforeToolCall",
      ids: () => nodes.map((node) => node.id),
      compile: () => () => undefined,
    }),
    contribute: (name: string, node: HookNode<TestCtx, TestRes>) => {
      assert.equal(name, HOOK_CHAIN_BEFORE_CALL);
      nodes.push(node);
      return () => {
        const index = nodes.indexOf(node);
        if (index >= 0) nodes.splice(index, 1);
      };
    },
  };
  ctx.provide(OPEN_SAC_HOOKS_SERVICE, service);
  assert.strictEqual(ctx.get(OPEN_SAC_HOOKS_SERVICE) as unknown, service);
});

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
