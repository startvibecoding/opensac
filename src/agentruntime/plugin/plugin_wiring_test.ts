// End-to-end wiring tests for the plugin door (P2c).
//
// These prove the three claims the wiring depends on: a plugin's tool reaches
// the Runtime's registry through the same contribution door as built-ins, a
// plugin's hook node runs after the kernel policy on the AgentManager
// construction path (ACP/Core), and a plugin's observer receives a run's
// canonical events and stops when the plugin is released.

import { assertEquals, assert } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { EVENT_TEXT_DELTA } from "../../agent/events.ts";
import { runtimeConfigOfManagedAgent } from "../../agent/manager.ts";
import { createMockProvider } from "../../provider/mock.ts";
import { type Model } from "../../provider/types.ts";
import { defaultSettings } from "../../config/settings.ts";
import { closeDatabases } from "../../session/root_db.ts";
import {
  installRegistryContributions,
  type RegistryContribution,
} from "../../tools/contribution.ts";
import { createRegistry } from "../../tools/tool.ts";
import { ExecutionRuntime } from "../execution.ts";
import { ExecutionPolicy, SOURCE_TUI, SOURCE_WE_CHAT } from "../source.ts";
import {
  buildBeforeToolCallChain,
  isBlockingToolResult,
} from "../tool_hook_chains.ts";
import {
  type AgentManagerOptions,
  type AgentManagerRuntime,
  createAgentManager,
} from "../agent_manager.ts";
import { parsePluginManifest } from "./manifest.ts";
import { PluginLoader } from "./plugin_loader.ts";
import { test } from "#testing";

const PLUGIN_ID = "acme.search";

const TOOL_AND_HOOK_SOURCE = [
  "export function register(ctx) {",
  "  ctx.tools.contribute({",
  "    id: 'search',",
  "    tools: () => [",
  "      {",
  "        name: () => 'web_search',",
  "        description: () => 'Search the web',",
  '        parameters: () => new TextEncoder().encode(\'{"type":"object"}\'),',
  "        execute: async () => ({ text: 'results' }),",
  "      },",
  "    ],",
  "  });",
  "  ctx.hooks.contribute('beforeToolCall', {",
  "    id: 'audit',",
  "    run: () => undefined,",
  "  });",
  "}",
].join("\n");

function fixture(source: string): { dir: string; entry: string } {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-wire-" });
  const entry = join(dir, "plugin.ts");
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/opensac-search",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: PLUGIN_ID,
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes: ["tools", "hooks", "events"],
          hooks: ["beforeToolCall"],
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(entry, source);
  return { dir, entry };
}

async function loadedHost(
  source: string,
  contributes: string[],
  hooks?: string[],
): Promise<{ host: PluginLoader; dir: string }> {
  const built = fixture(source);
  const manifest = parsePluginManifest({
    id: PLUGIN_ID,
    entry: "./plugin.ts",
    apiVersion: 1,
    contributes,
    ...(hooks === undefined ? {} : { hooks }),
  });
  const host = new PluginLoader({ isTrusted: () => true });
  const plugin = await host.load({
    id: manifest.id,
    dir: built.dir,
    entry: built.entry,
    manifest,
    source: "project",
  });
  assertEquals(plugin.state, "active", plugin.reason);
  return { host, dir: built.dir };
}

test("a plugin tool reaches the runtime registry through the contribution door", async () => {
  const { host, dir } = await loadedHost(
    TOOL_AND_HOOK_SOURCE,
    ["tools", "hooks", "events"],
    ["beforeToolCall"],
  );
  try {
    const registry = createRegistry(
      nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-reg-" }),
      undefined,
    );
    // Exactly how SessionRuntime.Builder.build installs them.
    const contributions: RegistryContribution[] = host.toolContributions();
    const scope = installRegistryContributions(registry, contributions);
    const tool = registry.get("web_search");
    assert(tool !== undefined, "the plugin tool must be installed");
    assertEquals(tool?.name(), "web_search");
    // The tool runs through the reviewed public ExternalTool bridge.
    const result = await tool?.execute({ signal: undefined } as never, {
      q: "opensac",
    });
    assertEquals((result as { text: string } | undefined)?.text, "results");
    // Releasing the plugin revokes exactly its tool.
    await host.release(PLUGIN_ID);
    scope.release();
    assert(registry.get("web_search") === undefined, "release must revoke");
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a plugin hook node runs after the kernel policy on the build path", async () => {
  const { host, dir } = await loadedHost(
    TOOL_AND_HOOK_SOURCE,
    ["tools", "hooks", "events"],
    ["beforeToolCall"],
  );
  try {
    const nodes = host.hookNodes("beforeToolCall");
    assertEquals(
      nodes.map((node) => node.id),
      [`plugin:${PLUGIN_ID}:audit`],
    );
    // The build path compiles exactly this list after the kernel policy node,
    // so ordering (and therefore "can only tighten") is a property of the
    // builders rather than of the adapter.
    const chain = buildBeforeToolCallChain(
      new ExecutionPolicy({ source: SOURCE_WE_CHAT }),
      undefined,
      nodes,
    );
    const hook = chain.compile(isBlockingToolResult);
    assertEquals(
      hook({
        toolCall: { name: "bash" },
        args: { command: "rm -rf /" },
      } as never)?.block,
      true,
    );
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("the AgentManager path installs the plugin hook node after the kernel gate", async () => {
  const { host, dir } = await loadedHost(
    TOOL_AND_HOOK_SOURCE,
    ["tools", "hooks", "events"],
    ["beforeToolCall"],
  );
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-work-",
  });
  const sessionDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-sess-",
  });
  try {
    // ACP and the Core host construct agents through createAgentManager; the
    // SessionRuntime satisfies AgentManagerRuntime and supplies the plugin
    // nodes through pluginHookNodes.
    const runtime: AgentManagerRuntime = {
      id: "s",
      manager: undefined,
      execution: undefined,
      entrySource: SOURCE_WE_CHAT,
      sandboxMgr: undefined,
      extraContext: "",
      ruleContent: "",
      skillsMgr: undefined,
      resolvedExecutionPolicy: () =>
        new ExecutionPolicy({ source: SOURCE_WE_CHAT }),
      expertState: () => ({ binding: null, mailbox: null }),
      pluginHookNodes: (point) => host.hookNodes(point),
    };
    const settings = defaultSettings();
    settings.sessionDir = sessionDir;
    const models: Model[] = [
      {
        id: "model",
        name: "Model",
        provider: "test-provider",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ];
    const manager = createAgentManager({
      runtime,
      provider: createMockProvider("test-provider", models, []),
      model: models[0],
      settings,
    } as AgentManagerOptions);
    const agent = manager.create({ id: "lead", workDir });
    const cfg = runtimeConfigOfManagedAgent(agent);
    const hook = cfg?.beforeToolCall;
    assert(hook !== undefined, "the managed agent must carry the hook chain");
    // The forced source still blocks high-risk bash: the plugin node cannot
    // relax the kernel gate even though it returns undefined (allow).
    assertEquals(
      hook?.({
        toolCall: { name: "bash" },
        args: { command: "rm -rf /" },
      } as never)?.block,
      true,
    );
    // A safe call falls through the kernel gate and the plugin node.
    assertEquals(
      hook?.({
        toolCall: { name: "bash" },
        args: { command: "ls -la" },
      } as never),
      undefined,
    );
  } finally {
    closeDatabases();
    await host.shutdown();
    nodeRuntime.removeSync(dir, { recursive: true });
    nodeRuntime.removeSync(workDir, { recursive: true });
    nodeRuntime.removeSync(sessionDir, { recursive: true });
  }
});

test("a plugin observer receives a run's canonical events", async () => {
  const source = [
    "export function register(ctx) {",
    "  ctx.events.subscribe((event) => {",
    "    globalThis.__wireSeen = String(event.type);",
    "  });",
    "}",
  ].join("\n");
  const { host, dir } = await loadedHost(source, ["events"]);
  try {
    // A SessionRuntime hands its run hub to the host exactly like this.
    const runtime = new ExecutionRuntime();
    host.attachObservers(runtime.observerHub);
    runtime.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "hello",
    } as never);
    assertEquals(
      (globalThis as Record<string, unknown>)["__wireSeen"],
      String(EVENT_TEXT_DELTA),
    );
    // Releasing the plugin detaches its observer from the hub.
    await host.release(PLUGIN_ID);
    delete (globalThis as Record<string, unknown>)["__wireSeen"];
    runtime.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "again",
    } as never);
    assertEquals(
      (globalThis as Record<string, unknown>)["__wireSeen"],
      undefined,
      "a released plugin must stop observing",
    );
  } finally {
    delete (globalThis as Record<string, unknown>)["__wireSeen"];
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a plugin observer stays attached to every run hub until release", async () => {
  const source = [
    "export function register(ctx) {",
    "  ctx.events.subscribe((event) => {",
    "    globalThis.__multiHub = String(event.type);",
    "  });",
    "}",
  ].join("\n");
  const { host, dir } = await loadedHost(source, ["events"]);
  const first = new ExecutionRuntime();
  const second = new ExecutionRuntime();
  try {
    host.attachObservers(first.observerHub);
    host.attachObservers(second.observerHub);
    first.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "one",
    } as never);
    assertEquals(
      (globalThis as Record<string, unknown>)["__multiHub"],
      String(EVENT_TEXT_DELTA),
    );
    delete (globalThis as Record<string, unknown>)["__multiHub"];
    second.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "two",
    } as never);
    assertEquals(
      (globalThis as Record<string, unknown>)["__multiHub"],
      String(EVENT_TEXT_DELTA),
      "attaching a second run must not overwrite the first detach handle",
    );
    await host.release(PLUGIN_ID);
    delete (globalThis as Record<string, unknown>)["__multiHub"];
    first.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "three",
    } as never);
    second.observeAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "four",
    } as never);
    assertEquals(
      (globalThis as Record<string, unknown>)["__multiHub"],
      undefined,
    );
  } finally {
    delete (globalThis as Record<string, unknown>)["__multiHub"];
    await host.shutdown();
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("an unfixed session source keeps the plugin node reachable", async () => {
  const { host, dir } = await loadedHost(
    TOOL_AND_HOOK_SOURCE,
    ["tools", "hooks"],
    ["beforeToolCall"],
  );
  try {
    // With no forced source the chain has no kernel policy node, so the plugin
    // node is the only one: a plugin may still block, it just can never be
    // bypassed by the kernel ordering.
    const chain = buildBeforeToolCallChain(
      new ExecutionPolicy({ source: SOURCE_TUI }),
      undefined,
      host.hookNodes("beforeToolCall"),
    );
    assertEquals(chain.ids(), [`plugin:${PLUGIN_ID}:audit`]);
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
