// Tests for plugin discovery (P2b).
//
// The global plugin directory lives under the process-wide config directory, so
// the global-source cases run inside an isolated `OPENSAC_DIR`. Keep this file
// sequential: the env var is process-wide.

import { assertEquals, assert } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { defaultSettings, parseSettings } from "../../config/settings.ts";
import {
  discoverPlugins,
  globalPluginDir,
  projectPluginDir,
  readPackage,
} from "./discovery.ts";
import { testWithIsolatedConfig as test } from "../../test_helpers.ts";

const MANIFEST = {
  id: "acme.search",
  entry: "./plugin.ts",
  apiVersion: 1,
  contributes: ["tools"],
};

function writePackage(dir: string, id: string, entry = "./plugin.ts"): string {
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: `@${id}/pkg`,
        version: "1.0.0",
        type: "module",
        opensac: { ...MANIFEST, id, entry },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(join(dir, entry.slice(2)), "export {};\n");
  return dir;
}

test("project plugins are discovered from .opensac/plugins", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    writePackage(
      join(workDir, ".opensac", "plugins", "acme.search"),
      "acme.search",
    );
    const result = discoverPlugins({ workDir });
    assertEquals(result.issues, []);
    assertEquals(
      result.plugins.map((plugin) => plugin.id),
      ["acme.search"],
    );
    assertEquals(result.plugins[0].source, "project");
    assertEquals(
      result.plugins[0].entry,
      join(workDir, ".opensac", "plugins", "acme.search", "plugin.ts"),
    );
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a project plugin overrides a global plugin with the same id", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    const globalDir = writePackage(
      join(globalPluginDir(), "acme.search"),
      "acme.search",
    );
    const projectDir = writePackage(
      join(workDir, ".opensac", "plugins", "acme.search"),
      "acme.search",
    );
    const result = discoverPlugins({ workDir });
    assertEquals(
      result.plugins.map((plugin) => plugin.dir),
      [projectDir],
      "the higher-precedence copy must win",
    );
    assert(globalDir !== projectDir);
    assertEquals(
      result.issues.map((issue) => issue.id),
      ["acme.search"],
      "the shadowed global copy is reported, not silently loaded",
    );
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a declaration can disable a discovered plugin", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    writePackage(
      join(workDir, ".opensac", "plugins", "acme.search"),
      "acme.search",
    );
    const result = discoverPlugins({
      workDir,
      settings: { plugins: [{ id: "acme.search", enabled: false }] },
    });
    assertEquals(result.plugins, []);
    assertEquals(result.issues, []);
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a declaration can point at an out-of-tree package", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  const outside = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-out-",
  });
  try {
    const dir = writePackage(join(outside, "pkg"), "acme.search");
    const result = discoverPlugins({
      workDir,
      settings: { plugins: [{ id: "acme.search", path: dir }] },
    });
    assertEquals(
      result.plugins.map((plugin) => plugin.source),
      ["declared"],
    );
    assertEquals(result.plugins[0].dir, dir);
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
    nodeRuntime.removeSync(outside, { recursive: true });
  }
});

test("a declaration whose id does not match the manifest is an issue", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  const outside = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-out-",
  });
  try {
    const dir = writePackage(join(outside, "pkg"), "acme.other");
    const result = discoverPlugins({
      workDir,
      settings: { plugins: [{ id: "acme.search", path: dir }] },
    });
    assertEquals(result.plugins, []);
    assertEquals(result.issues.length, 1);
    assert(result.issues[0].reason.includes("does not match declared id"));
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
    nodeRuntime.removeSync(outside, { recursive: true });
  }
});

test("a declaration without a path or a discovered package is an issue", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    const result = discoverPlugins({
      workDir,
      settings: { plugins: [{ id: "acme.search" }] },
    });
    assertEquals(result.plugins, []);
    assertEquals(result.issues.length, 1);
    assert(
      result.issues[0].reason.includes("no path and no discovered package"),
    );
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a malformed package is skipped, not fatal", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    const dir = join(workDir, ".opensac", "plugins", "broken");
    nodeRuntime.mkdirSync(dir, { recursive: true });
    nodeRuntime.writeTextFileSync(join(dir, "package.json"), "{ not json");
    writePackage(
      join(workDir, ".opensac", "plugins", "acme.search"),
      "acme.search",
    );
    const result = discoverPlugins({ workDir });
    assertEquals(
      result.plugins.map((plugin) => plugin.id),
      ["acme.search"],
      "a broken sibling must not hide a healthy plugin",
    );
    assertEquals(
      result.issues.map((issue) => issue.id),
      ["broken"],
    );
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("non-directory entries in a plugin directory are skipped", () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-plugin-proj-",
  });
  try {
    const pluginsDir = join(workDir, ".opensac", "plugins");
    writePackage(join(pluginsDir, "acme.search"), "acme.search");
    // The install directory also holds the trust record and other bookkeeping
    // files; they must not be scanned as plugin packages.
    nodeRuntime.writeTextFileSync(join(pluginsDir, "allow.json"), "{}");
    nodeRuntime.writeTextFileSync(join(pluginsDir, "README.md"), "notes");
    const result = discoverPlugins({ workDir });
    assertEquals(
      result.plugins.map((plugin) => plugin.id),
      ["acme.search"],
    );
    assertEquals(result.issues, []);
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("a directory without an opensac manifest is not a plugin", () => {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-plain-" });
  try {
    nodeRuntime.writeTextFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "plain", version: "1.0.0" }),
    );
    assertEquals(readPackage(dir, "project"), undefined);
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("project and global plugin directories follow the documented layout", () => {
  assertEquals(projectPluginDir("/work").endsWith(".opensac/plugins"), true);
  assertEquals(globalPluginDir().endsWith("plugins"), true);
});

test("settings round-trips the plugins declaration", () => {
  const settings = parseSettings(defaultSettings(), {
    plugins: [
      { id: "acme.search", path: "/opt/acme-search", enabled: true, api: 1 },
      { id: "ignored" },
      { nope: true },
      "not-an-object",
    ],
  });
  assertEquals(settings.plugins, [
    { id: "acme.search", path: "/opt/acme-search", enabled: true, api: 1 },
    { id: "ignored" },
  ]);
  const json = JSON.parse(JSON.stringify(settings.plugins)) as Array<
    Record<string, unknown>
  >;
  assertEquals(json[0].id, "acme.search");
  assertEquals(json[0].api, 1);
  // A second parse over the first keeps the array (no accidental merge).
  const again = parseSettings(settings, {});
  assertEquals(again.plugins, settings.plugins);
});
