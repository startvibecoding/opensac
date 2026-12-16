// Core RPC tests for the DSH WebUI client bundle projection.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { defaultSettings } from "../config/settings.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreExtensionHandler,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";
import { SOURCE_ACP } from "../agentruntime/source.ts";
import { trustPlugin, untrustPlugin } from "../agentruntime/plugin/trust.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

function writeGlobalClientPackage(): { id: string; code: string } {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const dir = join(configDir, "plugins", "acme.dsh-client-demo");
  nodeRuntime.mkdirSync(dir, { recursive: true });
  const code = [
    "window.__ModuleLoader__.load({",
    '  id: "@acme/dsh-client-demo",',
    "  factory: (require) => ({ apply() {} }),",
    "});",
    "",
  ].join("\n");
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/dsh-client-demo",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": "./index.mjs",
          "./client": { default: "./client.js" },
        },
        dsh: {
          bundle: { patch: "./cordis.patch.yml" },
          client: {
            platform: "web",
            inject: ["@deepseek-ai/dsh-client-ui-settings"],
          },
        },
        peerDependencies: { "@deepseek-ai/cordis": "^4.2.0" },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "cordis.patch.yml"),
    "- insert:\n    - id: dsh-client-demo\n      name: '@acme/dsh-client-demo'\n",
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    "export const name = 'dsh-client-demo';\nexport function apply() {}\n",
  );
  nodeRuntime.writeTextFileSync(join(dir, "client.js"), code);
  return { id: "dsh-client-demo", code };
}

test("the Core serves a dsh.client bundle only for trusted packages", async () => {
  const fixture = writeGlobalClientPackage();
  try {
    const handler = createProductionCoreExtensionHandler(defaultSettings());
    const signal = new AbortController().signal;
    await assertRejects(
      () => handler("manage.webui.plugin.bundle", { id: fixture.id }, signal),
      /not trusted/,
    );
    trustPlugin(fixture.id, "global");
    const result = (await handler(
      "manage.webui.plugin.bundle",
      { id: fixture.id },
      signal,
    )) as { id: string; packageName: string; code: string; bytes: number };
    assertEquals(result.id, fixture.id);
    assertEquals(result.packageName, "@acme/dsh-client-demo");
    assertEquals(result.code, fixture.code);
    assertEquals(result.bytes, fixture.code.length);
    assertStringIncludes(result.code, "__ModuleLoader__");
  } finally {
    untrustPlugin("dsh-client-demo");
  }
});

test("the Core refuses a package whose dsh.client bundle is unavailable", async () => {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const dir = join(configDir, "plugins", "acme.no-bundle");
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/no-bundle",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
        dsh: { client: { platform: "web" } },
        peerDependencies: { "@deepseek-ai/cordis": "^4.2.0" },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    "export const name = 'no-bundle';\nexport function apply() {}\n",
  );
  trustPlugin("acme.no-bundle", "global");
  try {
    const handler = createProductionCoreExtensionHandler(defaultSettings());
    const signal = new AbortController().signal;
    await assertRejects(
      () =>
        handler("manage.webui.plugin.bundle", { id: "acme.no-bundle" }, signal),
      /unavailable/,
    );
    assert((await handler("manage.plugins.list", {}, signal)) !== undefined);
  } finally {
    untrustPlugin("acme.no-bundle");
  }
});

test("the plugin projection carries DSH WebUI client metadata for the browser", async () => {
  const fixture = writeGlobalClientPackage();
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-webui-projection-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(settings),
    });
    try {
      const rows = (await host.plugins?.()) ?? [];
      const row = rows.find((entry) => entry.id === fixture.id);
      assert(row !== undefined, "the dsh client package must be projected");
      assertEquals(row.webuiClient?.declared, true);
      assertEquals(row.webuiClient?.platform, "web");
      assertEquals(row.webuiClient?.available, true);
      assertEquals(row.webuiClient?.inject, [
        "@deepseek-ai/dsh-client-ui-settings",
      ]);
      assertEquals(row.webuiClient?.reason, "");
    } finally {
      await host.close();
    }
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});
