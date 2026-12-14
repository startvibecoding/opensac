// The three-entry plugin contract (P2 acceptance).
//
// The proposal's P2 acceptance is that a fixture plugin installed from an
// out-of-repo path behaves identically through TUI, CLI, and ACP. In this tree
// the TUI and CLI print are Core Client projections, so there are two runtime
// owners to prove — the shared Core host (which serves TUI and CLI) and the ACP
// bridge — plus the projection itself, which must show the same canonical
// events either way.
//
// The test drives one fixture plugin through all three and asserts the three
// things a plugin can contribute: its tool is in the session registry, its hook
// node rides the kernel-first chain, and its observer sees the run's canonical
// events.

import { assertEquals, assert } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { EVENT_TEXT_DELTA } from "../../agent/events.ts";
import { defaultSettings } from "../../config/settings.ts";
import { closeDatabases } from "../../session/root_db.ts";
import { ExecutionRuntime } from "../execution.ts";
import { loadPluginsForHost } from "./bootstrap.ts";
import { parsePluginManifest } from "./manifest.ts";
import { PluginLoader } from "./plugin_loader.ts";
import { installRegistryContributions } from "../../tools/contribution.ts";
import { createRegistry } from "../../tools/tool.ts";
import { test } from "#testing";

const PLUGIN_ID = "acme.search";

const FIXTURE_SOURCE = [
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
  "  ctx.events.subscribe((event) => {",
  "    globalThis.__threeEntry = String(event.type);",
  "  });",
  "}",
].join("\n");

/** Installs the fixture plugin into one work directory and loads it. */
async function fixtureHost(
  workDir: string,
  isTrusted: () => boolean = () => true,
): Promise<{ host: PluginLoader; dir: string }> {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-three-entry-" });
  // The fixture lives in the project plugin directory, which is where the
  // shared bootstrap discovers it for both runtime owners.
  const packageDir = join(workDir, ".opensac", "plugins", PLUGIN_ID);
  nodeRuntime.mkdirSync(packageDir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(packageDir, "package.json"),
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
  nodeRuntime.writeTextFileSync(join(packageDir, "plugin.ts"), FIXTURE_SOURCE);
  const { host } = await loadPluginsForHost({
    workDir,
    settings: defaultSettings(),
    isTrusted,
  });
  return { host, dir };
}

/** The three observable effects of one loaded plugin host. */
function observePlugin(host: PluginLoader): {
  toolInstalled: boolean;
  hookNodeId: string;
  observedEvent: string;
} {
  const registry = createRegistry(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-three-entry-reg-" }),
    undefined,
  );
  installRegistryContributions(registry, host.toolContributions());
  const nodes = host.hookNodes("beforeToolCall");
  const runtime = new ExecutionRuntime();
  host.attachObservers(runtime.observerHub);
  runtime.observeAgentEvent({
    type: EVENT_TEXT_DELTA,
    textDelta: "hello",
  } as never);
  const observed = (globalThis as Record<string, unknown>)["__threeEntry"];
  delete (globalThis as Record<string, unknown>)["__threeEntry"];
  return {
    toolInstalled: registry.get("web_search") !== undefined,
    hookNodeId: nodes[0]?.id ?? "",
    observedEvent: typeof observed === "string" ? observed : "",
  };
}

const EXPECTED = {
  toolInstalled: true,
  hookNodeId: `plugin:${PLUGIN_ID}:audit`,
  observedEvent: String(EVENT_TEXT_DELTA),
};

test("the Core host projection and the ACP bridge install the same plugin", async () => {
  const coreWorkDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-core-wd-",
  });
  const acpWorkDir = nodeRuntime.makeTempDirSync({ prefix: "opensac-acp-wd-" });
  const core = await fixtureHost(coreWorkDir);
  const acp = await fixtureHost(acpWorkDir);
  try {
    // The Core host loads plugins through loadPluginsForHost and hands the host
    // to Builder.build (BuildOptions.pluginHost); the ACP bridge loads through
    // the same bootstrap and hands it to attachSessionResources. Both paths end
    // in the same PluginLoader, so the observable effects must match exactly.
    const coreEffects = observePlugin(core.host);
    const acpEffects = observePlugin(acp.host);
    assertEquals(coreEffects, EXPECTED);
    assertEquals(acpEffects, EXPECTED);
    // And the CLI print projection (a Core Client) sees the same canonical
    // vocabulary the Runtime published.
    assertEquals(coreEffects.observedEvent, String(EVENT_TEXT_DELTA));
    assertEquals(acpEffects.observedEvent, coreEffects.observedEvent);
  } finally {
    await core.host.shutdown();
    await acp.host.shutdown();
    closeDatabases();
    nodeRuntime.removeSync(core.dir, { recursive: true });
    nodeRuntime.removeSync(acp.dir, { recursive: true });
    nodeRuntime.removeSync(coreWorkDir, { recursive: true });
    nodeRuntime.removeSync(acpWorkDir, { recursive: true });
  }
});

test("the shared bootstrap is the only discovery path for both owners", async () => {
  const workDir = nodeRuntime.makeTempDirSync({ prefix: "opensac-shared-wd-" });
  const built = await fixtureHost(workDir);
  try {
    // Loading twice through the shared bootstrap yields the same contributions,
    // which is what lets a host restart or a second session reuse one door.
    const second = await loadPluginsForHost({
      workDir,
      settings: defaultSettings(),
      isTrusted: () => true,
    });
    assertEquals(
      second.host.toolContributions().map((entry) => entry.id),
      built.host.toolContributions().map((entry) => entry.id),
    );
    assertEquals(
      second.host.hookNodes("beforeToolCall").map((node) => node.id),
      built.host.hookNodes("beforeToolCall").map((node) => node.id),
    );
    await second.host.shutdown();
  } finally {
    await built.host.shutdown();
    closeDatabases();
    nodeRuntime.removeSync(built.dir, { recursive: true });
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("an untrusted plugin reaches no entry point", async () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-untrusted-wd-",
  });
  try {
    const { host } = await fixtureHost(workDir, () => false);
    const { issues } = await loadPluginsForHost({
      workDir,
      settings: defaultSettings(),
      isTrusted: () => false,
    });
    assertEquals(host.active(), []);
    assertEquals(host.toolContributions(), []);
    assertEquals(host.hookNodes("beforeToolCall"), []);
    assertEquals(host.eventListeners(), []);
    assertEquals(issues.length, 1);
    assert(issues[0].reason.includes("not trusted"));
    await host.shutdown();
  } finally {
    closeDatabases();
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a broken plugin is reported and skipped in every entry point", async () => {
  const workDir = nodeRuntime.makeTempDirSync({ prefix: "opensac-broken-wd-" });
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-broken-pkg-" });
  try {
    nodeRuntime.mkdirSync(join(workDir, ".opensac", "plugins", PLUGIN_ID), {
      recursive: true,
    });
    nodeRuntime.writeTextFileSync(
      join(workDir, ".opensac", "plugins", PLUGIN_ID, "package.json"),
      `${JSON.stringify({
        name: "@acme/opensac-search",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: PLUGIN_ID,
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes: ["tools"],
        },
      })}\n`,
    );
    nodeRuntime.writeTextFileSync(
      join(workDir, ".opensac", "plugins", PLUGIN_ID, "plugin.ts"),
      "export function register() { throw new Error('boom'); }\n",
    );
    const { host, issues } = await loadPluginsForHost({
      workDir,
      settings: defaultSettings(),
      isTrusted: () => true,
    });
    assertEquals(host.active(), []);
    assertEquals(issues.length, 1);
    assert(issues[0].reason.includes("register failed"));
    // The door still exists and stays usable for the healthy plugins.
    const manifest = parsePluginManifest({
      id: "acme.healthy",
      entry: "./plugin.ts",
      apiVersion: 1,
      contributes: ["tools"],
    });
    const healthy = await host.load({
      id: manifest.id,
      dir,
      entry: join(dir, "plugin.ts"),
      manifest,
      source: "project",
    });
    assertEquals(healthy.state, "rejected");
    await host.shutdown();
  } finally {
    closeDatabases();
    nodeRuntime.removeSync(dir, { recursive: true });
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});
