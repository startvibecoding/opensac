// Tests for standard dsh Cordis plugin package discovery and loading.
//
// The fixture is a real package shape from the dsh ecosystem: `package.json`
// declares a `dsh.bundle.patch`, the patch inserts a row with an id/config, and
// the entry module exports the Cordis standard `name`/`inject`/`apply`.

import { assert, assertEquals } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { readPackage } from "./discovery.ts";
import { PluginLoader } from "./plugin_loader.ts";
import { test } from "#testing";

function writeCordisPackage(
  entrySource: string,
  patch = [
    "- insert:",
    "    - id: demo",
    "      name: '@acme/dsh-demo'",
    "      config:",
    "        answer: 42",
  ].join("\n"),
): { dir: string; entry: string } {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-cordis-pkg-" });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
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
  nodeRuntime.writeTextFileSync(join(dir, "cordis.patch.yml"), `${patch}\n`);
  const entry = join(dir, "index.mjs");
  nodeRuntime.writeTextFileSync(entry, entrySource);
  return { dir, entry };
}

test("a dsh package is discovered as a standard Cordis plugin", () => {
  const fixture = writeCordisPackage(
    "export const name = 'demo'; export function apply() {}\n",
  );
  try {
    const discovered = readPackage(fixture.dir, "project");
    assert(discovered !== undefined, "the dsh package must be discovered");
    assertEquals(discovered.id, "demo");
    assertEquals(discovered.manifest.contributes, ["cordis"]);
    assertEquals(discovered.entry, fixture.entry);
    assertEquals(discovered.cordisComponents?.length, 1);
    assertEquals(discovered.cordisComponents?.[0]?.id, "demo");
    assertEquals(discovered.cordisComponents?.[0]?.config, { answer: 42 });
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a standard Cordis plugin mounts with its patch config and unloads", async () => {
  const fixture = writeCordisPackage(
    [
      "export const name = 'demo';",
      "export const inject = [];",
      "export function apply(ctx, config) {",
      "  globalThis.__cordisDemo = config;",
      "  ctx.effect(() => () => { globalThis.__cordisDemoDisposed = true; });",
      "}",
      "",
    ].join("\n"),
  );
  const discovered = readPackage(fixture.dir, "project");
  try {
    const host = new PluginLoader({ isTrusted: () => true });
    const loaded = await host.load({
      id: discovered!.id,
      dir: discovered!.dir,
      entry: discovered!.entry,
      manifest: discovered!.manifest,
      source: discovered!.source,
      ...(discovered!.cordisComponents === undefined
        ? {}
        : { cordisComponents: discovered!.cordisComponents }),
    });
    assertEquals(loaded.state, "active", loaded.reason);
    assertEquals((globalThis as Record<string, unknown>)["__cordisDemo"], {
      answer: 42,
    });
    await host.release("demo");
    assertEquals(
      (globalThis as Record<string, unknown>)["__cordisDemoDisposed"],
      true,
    );
    await host.shutdown();
  } finally {
    delete (globalThis as Record<string, unknown>)["__cordisDemo"];
    delete (globalThis as Record<string, unknown>)["__cordisDemoDisposed"];
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("a Cordis plugin waiting for an absent service is reported pending", async () => {
  const fixture = writeCordisPackage(
    [
      "export const name = 'demo';",
      "export const inject = ['missingService'];",
      "export function apply() { globalThis.__cordisPendingRan = true; }",
      "",
    ].join("\n"),
  );
  const discovered = readPackage(fixture.dir, "project");
  try {
    const host = new PluginLoader({ isTrusted: () => true });
    const loaded = await host.load({
      id: discovered!.id,
      dir: discovered!.dir,
      entry: discovered!.entry,
      manifest: discovered!.manifest,
      source: discovered!.source,
      ...(discovered!.cordisComponents === undefined
        ? {}
        : { cordisComponents: discovered!.cordisComponents }),
    });
    assertEquals(loaded.state, "pending");
    assert(loaded.reason.includes("missingService"), loaded.reason);
    assertEquals(
      (globalThis as Record<string, unknown>)["__cordisPendingRan"],
      undefined,
    );
    await host.shutdown();
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});

test("dynamic !!js config expressions are rejected at discovery", () => {
  const fixture = writeCordisPackage(
    "export function apply() {}\n",
    [
      "- insert:",
      "    - id: demo",
      "      name: '@acme/dsh-demo'",
      "      config:",
      "        token: !!js 'process.env.TOKEN'",
    ].join("\n"),
  );
  try {
    let message = "";
    try {
      readPackage(fixture.dir, "project");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    assert(message.includes("dynamic !!js config"), message);
  } finally {
    nodeRuntime.removeSync(fixture.dir, { recursive: true });
  }
});
