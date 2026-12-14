// Tests for the `opensac plugin` subcommand tree (P2 finishing slice).
//
// Install/list/remove touch the process-wide config directory, so every case
// runs inside an isolated `OPENSAC_DIR`. Keep this file sequential.

import { assertEquals, assert } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { executePluginCommand, executePluginSearchCommand } from "./plugin.ts";
import { createRootCommand } from "./command.ts";
import { globalPluginDir } from "../agentruntime/plugin/discovery.ts";
import { isPluginTrusted } from "../agentruntime/plugin/trust.ts";
import { npmSpecPackageName } from "../agentruntime/plugin/npm_source.ts";
import { saveGlobalSettingsPatch } from "../config/settings.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

const PLUGIN_ID = "acme.search";

function writePackage(dir: string): string {
  nodeRuntime.mkdirSync(dir, { recursive: true });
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
          contributes: ["tools"],
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(join(dir, "plugin.ts"), "export {};\n");
  return dir;
}

function run(options: Parameters<typeof executePluginCommand>[0]) {
  const lines: string[] = [];
  const result = executePluginCommand({
    ...options,
    write: (line: string) => lines.push(line),
  });
  return { result, text: lines.join("\n") };
}

test("install copies the package and grants trust", () => {
  const source = writePackage(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plugin-src-" }),
  );
  try {
    const { result, text } = run({ action: "install", argument: source });
    assertEquals(result.exitCode, 0, text);
    assertEquals(isPluginTrusted(PLUGIN_ID), true);
    const installed = join(globalPluginDir(), PLUGIN_ID, "package.json");
    const info = nodeRuntime.statSync(installed);
    assertEquals(
      info.isFile,
      true,
      "the package must be copied into the install dir",
    );
    assert(text.includes(`Installed plugin ${PLUGIN_ID}`));
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("install rejects a non-plugin directory and an npm spec", () => {
  const plain = nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plain-" });
  try {
    nodeRuntime.writeTextFileSync(
      join(plain, "package.json"),
      JSON.stringify({ name: "plain", version: "1.0.0" }),
    );
    const notPlugin = run({ action: "install", argument: plain });
    assertEquals(notPlugin.result.exitCode, 1);
    assert(notPlugin.text.includes("not an OpenSAC plugin package"));
    const missing = run({ action: "install" });
    assertEquals(missing.result.exitCode, 2);
    // An npm spec that cannot be staged reports the failure, never a silent
    // success: the staging step throws and the command exits non-zero.
    const broken = run({
      action: "install",
      argument: "@acme/opensac-search",
      stagePackage: () => {
        throw new Error(
          "npm install @acme/opensac-search failed: 404 Not Found",
        );
      },
    });
    assertEquals(broken.result.exitCode, 1);
    assert(broken.text.includes("404 Not Found"));
  } finally {
    nodeRuntime.removeSync(plain, { recursive: true });
  }
});

test("list projects discovery and trust without importing a plugin", () => {
  const source = writePackage(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plugin-src-" }),
  );
  try {
    run({ action: "install", argument: source });
    const untrusted = run({ action: "list" });
    assertEquals(untrusted.result.exitCode, 0);
    // The built-in layer leads the projection: these are the capabilities this
    // build actually runs, so a list without them described a plugin system
    // nobody was using (proposal §6.4 item 1).
    const rows = untrusted.result.payload["plugins"] as Array<
      Record<string, unknown>
    >;
    const builtins = rows.filter((row) => row["source"] === "builtin");
    assert(
      builtins.some((row) => row["id"] === "builtin:core-tools"),
      "the always-installed core tool set must be listed",
    );
    const providers = builtins.find((row) => row["id"] === "builtin:providers");
    assert(
      providers !== undefined,
      "the default providers must be one built-in",
    );
    assertEquals(providers?.["enabled"], true);
    assertEquals(providers?.["contributes"], ["providers"]);
    const cron = builtins.find((row) => row["id"] === "builtin:cron");
    assert(cron !== undefined, "cron must be one built-in plugin");
    assertEquals(cron?.["enabled"], true);
    assertEquals(cron?.["contributes"], ["cron"]);
    const browser = builtins.find((row) => row["id"] === "builtin:browser");
    assert(browser !== undefined, "browser must be one built-in plugin");
    assertEquals(browser?.["contributes"], ["tools"]);
    const context = builtins.find(
      (row) => row["id"] === "builtin:context-files",
    );
    assert(context !== undefined, "context files must be one built-in plugin");
    assertEquals(context?.["enabled"], true);
    assertEquals(context?.["contributes"], ["context"]);
    assert(
      builtins.every((row) => row["trusted"] === true),
      "a compiled-in capability is trusted by construction",
    );
    const installed = rows.find((row) => row["id"] === PLUGIN_ID);
    assertEquals(installed?.["trusted"], true);
    assert(untrusted.text.includes("trusted"));
    assert(untrusted.text.includes("Built-in capabilities"));

    // JSON output is machine-readable, and keeps both layers.
    const json = run({ action: "list", json: true });
    const parsed = JSON.parse(json.text) as {
      plugins: Array<{ id: string; source: string }>;
    };
    assertEquals(
      parsed.plugins
        .filter((entry) => entry.source !== "builtin")
        .map((entry) => entry.id),
      [PLUGIN_ID],
    );
    assert(
      parsed.plugins.some((entry) => entry.source === "builtin"),
      "the JSON projection carries the built-ins too",
    );
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("remove drops the installed package and its trust", () => {
  const source = writePackage(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plugin-src-" }),
  );
  try {
    run({ action: "install", argument: source });
    const removed = run({ action: "remove", argument: PLUGIN_ID });
    assertEquals(removed.result.exitCode, 0, removed.text);
    assertEquals(isPluginTrusted(PLUGIN_ID), false);
    let gone = false;
    try {
      nodeRuntime.statSync(join(globalPluginDir(), PLUGIN_ID));
    } catch {
      gone = true;
    }
    assertEquals(gone, true, "the installed package must be deleted");
    // Removing again is a no-op, not an error.
    const again = run({ action: "remove", argument: PLUGIN_ID });
    assertEquals(again.result.exitCode, 0);
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("remove refuses a path-like id and never deletes outside the install dir", () => {
  const source = writePackage(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plugin-src-" }),
  );
  try {
    const traversal = run({ action: "remove", argument: "../../etc" });
    assertEquals(traversal.result.exitCode, 2);
    assertEquals(nodeRuntime.statSync(source).isDirectory, true);
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("the root command tree exposes plugin install/list/remove/search", async () => {
  const root = createRootCommand("0.0.0-test");
  const help = await root.getHelp();
  assert(
    help.includes("plugin"),
    `root help must list the plugin command:\n${help}`,
  );
  const plugin = (
    root as unknown as {
      getCommands(): Array<{ getName(): string; getHelp(): Promise<string> }>;
    }
  )
    .getCommands()
    .find((entry) => entry.getName() === "plugin");
  assert(plugin !== undefined, "the plugin command must be registered");
  const pluginHelp = await plugin!.getHelp();
  for (const name of ["install", "list", "remove", "search"]) {
    assert(pluginHelp.includes(name), `plugin help must list ${name}`);
  }
});

test("install accepts a standard dsh Cordis package", () => {
  const source = nodeRuntime.makeTempDirSync({
    prefix: "opensac-cli-cordis-src-",
  });
  try {
    nodeRuntime.writeTextFileSync(
      join(source, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/dsh-demo",
          version: "1.0.0",
          type: "module",
          exports: { ".": "./index.mjs" },
          dsh: { bundle: { patch: "./cordis.patch.yml" } },
          peerDependencies: { "@deepseek-ai/cordis": "^4.2.0" },
        },
        null,
        2,
      )}\n`,
    );
    nodeRuntime.writeTextFileSync(
      join(source, "cordis.patch.yml"),
      "- insert:\n    - id: demo\n      name: '@acme/dsh-demo'\n",
    );
    nodeRuntime.writeTextFileSync(
      join(source, "index.mjs"),
      "export const name = 'demo';\nexport function apply() {}\n",
    );
    const installed = run({ action: "install", argument: source });
    assertEquals(installed.result.exitCode, 0, installed.text);
    assertEquals(installed.result.payload["installed"], "demo");
    assertEquals(installed.result.payload["contributes"], ["cordis"]);
    assertEquals(isPluginTrusted("demo"), true);
    const list = run({ action: "list", json: true });
    const rows = list.result.payload["plugins"] as Array<
      Record<string, unknown>
    >;
    const row = rows.find((entry) => entry["id"] === "demo");
    assertEquals(row?.["source"], "global");
    assertEquals(row?.["contributes"], ["cordis"]);
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("install accepts an npm spec and trusts the staged package", async () => {
  const source = writePackage(
    nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-plugin-npm-src-" }),
  );
  try {
    const { result, text } = run({
      action: "install",
      argument: "@acme/opensac-search@1.0.0",
      // The staging step is the npm boundary: it is injected so the test does
      // not touch the network, and everything after it is the real path.
      stagePackage: (spec, stageDir) => {
        const dir = join(stageDir, "node_modules", "@acme", "opensac-search");
        nodeRuntime.mkdirSync(dir, { recursive: true });
        for (const entry of nodeRuntime.readDirSync(source)) {
          const from = join(source, entry.name);
          nodeRuntime.copyFileSync(from, join(dir, entry.name));
        }
        // A runtime dependency installed beside the staged package must travel
        // with it; otherwise a real plugin with dependencies cannot import.
        const depDir = join(stageDir, "node_modules", "demo-dep");
        nodeRuntime.mkdirSync(depDir, { recursive: true });
        nodeRuntime.writeTextFileSync(join(depDir, "index.js"), "export {};\n");
        return { dir, packageName: npmSpecPackageName(spec) };
      },
    });
    assertEquals(result.exitCode, 0);
    assertEquals(result.payload["installed"], PLUGIN_ID);
    assertEquals(result.payload["source"], "npm");
    assertEquals(result.payload["package"], "@acme/opensac-search");
    assert(text.includes("Installed plugin"));
    // The installed package is discoverable and trusted, exactly like a local
    // install: the distribution channel is not a second class of plugin. The
    // built-in layer leads the list, so the package is found by id.
    const list = run({ action: "list" });
    const rows = list.result.payload["plugins"] as Array<
      Record<string, unknown>
    >;
    const row = rows.find((entry) => entry["id"] === PLUGIN_ID);
    assertEquals(row?.["source"], "global");
    assertEquals(row?.["trusted"], true);
    assertEquals(
      nodeRuntime.statSync(
        join(
          globalPluginDir(),
          PLUGIN_ID,
          "node_modules",
          "demo-dep",
          "index.js",
        ),
      ).isFile,
      true,
      "runtime dependencies must be copied beside the installed plugin",
    );
  } finally {
    nodeRuntime.removeSync(source, { recursive: true });
  }
});

test("plugin search reads a configured dshmarket catalog without installing", async () => {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-cli-market-" });
  const catalogFile = join(dir, "plugins.json");
  nodeRuntime.writeTextFileSync(
    catalogFile,
    `${JSON.stringify(
      {
        updated: "2026-12-15",
        categories: { theme: { en: "Themes", zh: "主题" } },
        plugins: [
          {
            name: "dsh-theme-holo",
            owner: "1015677515",
            category: "theme",
            description: { en: "Holo theme" },
            npm: "dsh-theme-holo",
            stars: 26,
          },
          {
            name: "dsh-neo-skin",
            owner: "0nt-one",
            category: "theme",
            description: { en: "No npm package" },
            npm: null,
            stars: 20,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  saveGlobalSettingsPatch({ dshMarket: { catalogFile } });
  try {
    const jsonLines: string[] = [];
    const json = await executePluginSearchCommand({
      argument: "holo",
      json: true,
      write: (line) => jsonLines.push(line),
    });
    assertEquals(json.exitCode, 0);
    const parsed = JSON.parse(jsonLines.join("\n")) as {
      available: boolean;
      entries: Array<{ name: string; installable: boolean }>;
    };
    assertEquals(parsed.available, true);
    assertEquals(
      parsed.entries.map((entry) => entry.name),
      ["dsh-theme-holo"],
    );
    assertEquals(parsed.entries[0]?.installable, true);

    const textLines: string[] = [];
    const text = await executePluginSearchCommand({
      argument: "theme",
      write: (line) => textLines.push(line),
    });
    assertEquals(text.exitCode, 0);
    const rendered = textLines.join("\n");
    assert(rendered.includes("dsh-theme-holo"));
    assert(rendered.includes("opensac plugin install dsh-theme-holo"));
    assert(rendered.includes("not installable"));
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
