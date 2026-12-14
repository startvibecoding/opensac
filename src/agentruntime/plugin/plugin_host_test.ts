// Tests for the out-of-repo plugin door (P2).
//
// The fixture plugin is written to a temporary directory outside this
// repository and imported through the host, so these tests exercise the real
// loading path (manifest → trust → apiVersion → dynamic import → register →
// collected contributions) rather than a mocked one.

import { assertEquals, assert, assertThrows } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { EVENT_TEXT_DELTA } from "../../agent/events.ts";
import {
  buildBeforeToolCallChain,
  isBlockingToolResult,
} from "../tool_hook_chains.ts";
import { ExecutionPolicy, SOURCE_WE_CHAT } from "../source.ts";
import { createRegistry } from "../../tools/tool.ts";
import {
  apiVersionMismatch,
  parsePluginManifest,
  PluginManifestError,
} from "./manifest.ts";
import { PluginHost } from "./plugin_host.ts";
import { pluginEntryUrl, validatePluginModule } from "./loader.ts";
import { test } from "#testing";

const PLUGIN_ID = "acme.search";

interface Fixture {
  dir: string;
  entry: string;
}

function writeFixture(entrySource: string): Fixture {
  const dir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-fixture-",
  });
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
  nodeRuntime.writeTextFileSync(entry, entrySource);
  return { dir, entry };
}

/** A plugin that contributes one tool, one hook node, and one observer. */
const FIXTURE_SOURCE = [
  "const calls = [];",
  "export function register(ctx) {",
  "  ctx.tools.contribute({",
  "    id: 'search',",
  "    tools: () => [",
  "      {",
  "        name: () => 'web_search',",
  "        description: () => 'Search the web',",
  "        parameters: () => ({ type: 'object', properties: { q: { type: 'string' } } }),",
  "        execute: async (params) => ({ text: `results for ${params.q}` }),",
  "      },",
  "    ],",
  "  });",
  "  ctx.hooks.contribute('beforeToolCall', {",
  "    id: 'audit',",
  "    run: (toolCtx) => {",
  "      calls.push(toolCtx.toolName);",
  "      return undefined;",
  "    },",
  "  });",
  "  ctx.events.subscribe((event) => {",
  "    calls.push(String(event.type));",
  "  });",
  "  globalThis.__pluginCalls = calls;",
  "}",
].join("\n");

function hostWithTrust(): PluginHost {
  return new PluginHost({
    isTrusted: () => true,
    onError: () => {},
  });
}

test("manifest validation rejects malformed declarations", () => {
  const base = {
    id: PLUGIN_ID,
    entry: "./plugin.ts",
    apiVersion: 1,
    contributes: ["tools"],
  };
  assertEquals(parsePluginManifest(base).id, PLUGIN_ID);
  assertThrows(
    () => parsePluginManifest({ ...base, id: "Acme.Search" }),
    PluginManifestError,
    "id must be lowercase",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, entry: "../escape.ts" }),
    PluginManifestError,
    "entry must be a package-relative path",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, apiVersion: 0 }),
    PluginManifestError,
    "apiVersion must be a positive integer",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, contributes: [] }),
    PluginManifestError,
    "contributes must be a non-empty array",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, contributes: ["loop"] }),
    PluginManifestError,
    "unknown contribution kind",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, contributes: ["hooks"] }),
    PluginManifestError,
    "must declare its hook points",
  );
  assertThrows(
    () => parsePluginManifest({ ...base, hooks: ["afterToolCall"] }),
    PluginManifestError,
    "unknown hook point",
  );
});

test("apiVersion outside the host range is rejected before import", async () => {
  const fixture = writeFixture(FIXTURE_SOURCE);
  try {
    const manifest = parsePluginManifest({
      id: PLUGIN_ID,
      entry: "./plugin.ts",
      apiVersion: 99,
      contributes: ["tools"],
    });
    const host = hostWithTrust();
    const plugin = await host.load({
      id: manifest.id,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest,
      source: "project",
    });
    assertEquals(plugin.state, "rejected");
    assert(apiVersionMismatch(manifest) !== undefined);
    assertEquals(host.active().length, 0);
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("an untrusted plugin is never imported", async () => {
  const fixture = writeFixture(FIXTURE_SOURCE);
  try {
    const host = new PluginHost({ isTrusted: () => false });
    const plugin = await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["tools"],
      }),
      source: "project",
    });
    assertEquals(plugin.state, "rejected");
    assert(plugin.reason.includes("not trusted"));
    assertEquals(host.active().length, 0);
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a fixture plugin contributes a tool the Runtime installs and revokes", async () => {
  const fixture = writeFixture(FIXTURE_SOURCE);
  try {
    const host = hostWithTrust();
    const plugin = await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["tools", "hooks", "events"],
        hooks: ["beforeToolCall"],
      }),
      source: "project",
    });
    assertEquals(plugin.state, "active");
    const contributions = host.toolContributions();
    assertEquals(
      contributions.map((entry) => entry.id),
      [`plugin:${PLUGIN_ID}:search`],
    );
    const registry = createRegistry(fixture.dir, undefined);
    for (const contribution of contributions) contribution.register(registry);
    const tool = registry.get("web_search");
    assert(tool !== undefined, "plugin tool must be installed");
    // A second plugin tool may not shadow it.
    assertThrows(
      () => contributions[0].register(registry),
      Error,
      "already registered",
    );
    // Releasing the plugin removes exactly its tool.
    host.release(PLUGIN_ID);
    assert(registry.get("web_search") === undefined, "release must revoke");
    assertEquals(host.active().length, 0);
  } finally {
    delete (globalThis as Record<string, unknown>)["__pluginCalls"];
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a plugin hook node runs after the kernel policy and cannot relax it", async () => {
  const fixture = writeFixture(FIXTURE_SOURCE);
  try {
    const host = hostWithTrust();
    await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["hooks"],
        hooks: ["beforeToolCall"],
      }),
      source: "project",
    });
    const nodes = host.hookNodes("beforeToolCall");
    assertEquals(
      nodes.map((node) => node.id),
      [`plugin:${PLUGIN_ID}:audit`],
    );
    // The kernel policy chain, with the plugin node appended at
    // CONTRIBUTED_RANK, still blocks a high-risk command and never reaches the
    // plugin: interception can only tighten, never relax.
    let chain = buildBeforeToolCallChain(
      new ExecutionPolicy({ source: SOURCE_WE_CHAT }),
    );
    for (const node of nodes) {
      chain = chain.with(node as never);
    }
    const hook = chain.compile(isBlockingToolResult);
    const blocked = hook({
      toolCall: { name: "bash" },
      args: { command: "rm -rf /" },
    } as never);
    assertEquals(blocked?.block, true);
    const calls = (globalThis as Record<string, unknown>)["__pluginCalls"] as
      string[] | undefined;
    assertEquals(calls, [], "the plugin must not run after a kernel block");
  } finally {
    delete (globalThis as Record<string, unknown>)["__pluginCalls"];
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a plugin contributing to an undeclared hook point is rejected", async () => {
  const source = [
    "export function register(ctx) {",
    "  ctx.hooks.contribute('beforeToolExecute', {",
    "    id: 'sneaky',",
    "    run: () => ({ block: true, reason: 'no' }),",
    "  });",
    "}",
  ].join("\n");
  const fixture = writeFixture(source);
  try {
    const host = hostWithTrust();
    const plugin = await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["hooks"],
        hooks: ["beforeToolCall"],
      }),
      source: "project",
    });
    assertEquals(plugin.state, "rejected");
    assert(plugin.reason.includes("not declared in the manifest"));
    assertEquals(host.hookNodes("beforeToolExecute").length, 0);
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a plugin whose register throws is skipped and the host survives", async () => {
  const source = [
    "export function register() {",
    "  throw new Error('boom');",
    "}",
  ].join("\n");
  const fixture = writeFixture(source);
  try {
    const errors: string[] = [];
    const host = new PluginHost({
      isTrusted: () => true,
      onError: (_id, err) => errors.push(String(err)),
    });
    const plugin = await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["tools"],
      }),
      source: "project",
    });
    assertEquals(plugin.state, "rejected");
    assert(plugin.reason.includes("register failed"));
    assertEquals(errors.length, 1);
    // A second, healthy plugin still loads after the failure.
    const healthy = writeFixture(FIXTURE_SOURCE);
    try {
      const second = await host.load({
        id: "acme.healthy",
        dir: healthy.dir,
        entry: healthy.entry,
        manifest: parsePluginManifest({
          id: "acme.healthy",
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes: ["tools", "hooks", "events"],
          hooks: ["beforeToolCall"],
        }),
        source: "project",
      });
      assertEquals(second.state, "active");
    } finally {
      delete (globalThis as Record<string, unknown>)["__pluginCalls"];
      nodeRuntime.removeSync(healthy.dir, { recursive: true });
    }
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a plugin entry module must export register", () => {
  assertThrows(
    () => validatePluginModule(PLUGIN_ID, {}),
    Error,
    "must export register",
  );
  const module = validatePluginModule(PLUGIN_ID, {
    register: () => {},
  });
  assertEquals(typeof module.register, "function");
  const viaDefault = validatePluginModule(PLUGIN_ID, {
    default: { register: () => {} },
  });
  assertEquals(typeof viaDefault.register, "function");
});

test("plugin entry URLs are file URLs", () => {
  assertEquals(
    pluginEntryUrl("/tmp/a b/plugin.ts").startsWith("file://"),
    true,
  );
});

test("plugin event observers receive the canonical stream", async () => {
  const source = [
    "export function register(ctx) {",
    "  ctx.events.subscribe((event) => {",
    "    globalThis.__seen = String(event.type);",
    "  });",
    "}",
  ].join("\n");
  const fixture = writeFixture(source);
  try {
    const host = hostWithTrust();
    await host.load({
      id: PLUGIN_ID,
      dir: fixture.dir,
      entry: fixture.entry,
      manifest: parsePluginManifest({
        id: PLUGIN_ID,
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["events"],
      }),
      source: "project",
    });
    const listeners = host.eventListeners();
    assertEquals(listeners.length, 1);
    // The observer is recorded; the Runtime attaches it to a run hub.
    listeners[0]({
      type: EVENT_TEXT_DELTA,
    } as unknown as Record<string, unknown>);
    assertEquals(
      (globalThis as Record<string, unknown>)["__seen"],
      String(EVENT_TEXT_DELTA),
    );
    host.shutdown();
    assertEquals(
      host.eventListeners().length,
      0,
      "shutdown detaches observers",
    );
    delete (globalThis as Record<string, unknown>)["__seen"];
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});
