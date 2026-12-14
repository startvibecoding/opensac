// Core projection/resource tests for plugin-contributed appearance.
//
// Proves the Core exposes only trusted, registered, compatible themes, serves
// only declared resources, keeps absolute paths and secret material out of the
// projection, and persists the display selection sparsely in settings.json.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import { decodeBase64 } from "../compat/encoding.ts";
import { fromFileUrl, join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { defaultSettings, type Settings } from "../config/settings.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreExtensionHandler,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";
import { createPluginHostProvider } from "../agentruntime/plugin/bootstrap.ts";
import { createAppearanceController } from "../agentruntime/plugin/appearance_controller.ts";
import { installPluginPackage } from "../agentruntime/plugin/management.ts";
import { SOURCE_ACP } from "../agentruntime/source.ts";
import type { CoreRuntimeHost } from "./runtime.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

const AURORA_SOURCE = fromFileUrl(
  new URL("../../examples/plugins/appearance-aurora/", import.meta.url),
);

function writeUntrustedPackage(): void {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const dir = join(configDir, "plugins", "acme.untrusted");
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/opensac-untrusted-appearance",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: "acme.untrusted",
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes: ["appearance"],
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "plugin.ts"),
    [
      "export function register(ctx) {",
      "  ctx.appearance.contribute({",
      "    contractVersion: 1,",
      "    id: 'acme.untrusted.theme',",
      "    name: 'Untrusted',",
      "    version: '1.0.0',",
      "    targets: ['webui'],",
      "    themeType: 'palette',",
      "    modes: ['light'],",
      "    colors: { light: { background: '#ffffff' } },",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
}

function writeIncompatibleDshSource(): string {
  const dir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-incompatible-dsh-",
  });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/client-only",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
        dsh: {
          bundle: { patch: "./cordis.patch.yml" },
          client: { inject: ["@deepseek-ai/dsh-client-ui-theme"] },
        },
        keywords: ["dsh-plugin", "theme"],
        peerDependencies: { "@deepseek-ai/cordis": "^4.2.0" },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "cordis.patch.yml"),
    "- insert:\n    - id: client-only\n      name: '@acme/client-only'\n",
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    "export const name = 'client-only';\nexport function apply() {}\n",
  );
  return dir;
}

interface Fixture {
  host: CoreRuntimeHost;
  settings: Settings;
  provider: ReturnType<typeof createPluginHostProvider>;
  handler: ReturnType<typeof createProductionCoreExtensionHandler>;
  signal: AbortSignal;
  configDir: string;
  workDir: string;
}

async function setup(): Promise<Fixture> {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-core-appearance-work-",
  });
  installPluginPackage(AURORA_SOURCE);
  const incompatibleSource = writeIncompatibleDshSource();
  try {
    installPluginPackage(incompatibleSource);
  } finally {
    nodeRuntime.removeSync(incompatibleSource, { recursive: true });
  }
  writeUntrustedPackage();
  const settings = defaultSettings();
  settings.sessionDir = join(workDir, "sessions");
  const provider = createPluginHostProvider({ workDir, settings });
  const controller = createAppearanceController({
    settings,
    pluginHost: provider,
  });
  const hostRef: { current?: CoreRuntimeHost } = {};
  const handler = createProductionCoreExtensionHandler(settings, {
    pluginProjection: async () => (await hostRef.current?.plugins?.()) ?? [],
    appearanceController: controller,
  });
  const host = await createCoreRuntimeHost({
    source: SOURCE_ACP,
    workDir,
    settings,
    providerName: "",
    modelID: "",
    dependencies: createProductionCoreRuntimeDependencies(
      settings,
      undefined,
      provider,
    ),
    extension: handler,
  });
  hostRef.current = host;
  return {
    host,
    settings,
    provider,
    handler,
    signal: new AbortController().signal,
    configDir,
    workDir,
  };
}

test("Core projects only trusted compatible themes and reports incompatible ones", async () => {
  const fixture = await setup();
  try {
    const listed = (await fixture.handler(
      "manage.appearance.list",
      {},
      fixture.signal,
    )) as {
      available: boolean;
      selectedId: string;
      themes: Array<{
        id: string;
        pluginId: string;
        wallpaper: { bytes: number } | null;
      }>;
      incompatible: Array<{ pluginId: string; reason: string }>;
    };
    assertEquals(listed.available, true);
    assertEquals(listed.selectedId, "");
    assertEquals(
      listed.themes.map((theme) => theme.id),
      ["acme.aurora"],
    );
    assertEquals(listed.themes[0]?.pluginId, "acme.aurora");
    assertEquals(listed.themes[0]?.wallpaper?.bytes, 4559);
    const incompatible = listed.incompatible.find(
      (entry) => entry.pluginId === "client-only",
    );
    assert(incompatible !== undefined, "incompatible DSH theme must be listed");
    assertStringIncludes(
      incompatible.reason,
      "incompatible DSH appearance plugin",
    );
    assertStringIncludes(
      incompatible.reason,
      "@deepseek-ai/dsh-client-ui-theme",
    );
    // Neither absolute paths nor secret/config fields leak into the projection.
    const serialized = JSON.stringify(listed);
    assert(
      !serialized.includes(fixture.configDir),
      "config path must not leak",
    );
    assert(!serialized.includes(fixture.workDir), "work path must not leak");
    assert(!serialized.includes("apiToken"));
    assert(!serialized.includes("password"));
  } finally {
    await fixture.host.close();
    await fixture.provider.close();
    nodeRuntime.removeSync(fixture.workDir, { recursive: true });
  }
});

test("selection is a sparse settings.json preference and resources are authorized", async () => {
  const fixture = await setup();
  try {
    const selected = (await fixture.handler(
      "manage.appearance.set",
      { id: "acme.aurora" },
      fixture.signal,
    )) as {
      selectedId: string;
      themes: Array<{ id: string; selected: boolean }>;
    };
    assertEquals(selected.selectedId, "acme.aurora");
    assertEquals(selected.themes[0]?.selected, true);
    const current = (await fixture.handler(
      "manage.appearance.get",
      {},
      fixture.signal,
    )) as { selectedId: string };
    assertEquals(current.selectedId, "acme.aurora");

    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(fixture.configDir, "settings.json")),
    ) as Record<string, unknown>;
    assertEquals(raw["appearance"], "acme.aurora");
    assert(raw["core"] !== undefined, "sparse patch must preserve siblings");
    const effective = await fixture.host.settingsDocument({
      scope: "effective",
      workDir: fixture.workDir,
    });
    assertEquals(effective.appearance, "acme.aurora");

    const resource = (await fixture.handler(
      "manage.appearance.resource",
      { themeId: "acme.aurora", resource: "wallpaper" },
      fixture.signal,
    )) as {
      mediaType: string;
      bytes: number;
      contentBase64: string;
    };
    assertEquals(resource.mediaType, "image/png");
    assertEquals(resource.bytes, 4559);
    const bytes = decodeBase64(resource.contentBase64);
    assertEquals(bytes.byteLength, 4559);
    assertEquals([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    await assertRejects(
      () =>
        fixture.handler(
          "manage.appearance.resource",
          { themeId: "acme.untrusted.theme" },
          fixture.signal,
        ),
      Error,
      "not registered",
    );
    await assertRejects(
      () =>
        fixture.handler(
          "manage.appearance.resource",
          { themeId: "acme.aurora", resource: "../plugin.ts" },
          fixture.signal,
        ),
      Error,
      "not supported",
    );
    await assertRejects(
      () =>
        fixture.handler(
          "manage.appearance.set",
          { id: "acme.untrusted.theme" },
          fixture.signal,
        ),
      Error,
      "not installed or compatible",
    );

    const cleared = (await fixture.handler(
      "manage.appearance.set",
      { enabled: false },
      fixture.signal,
    )) as { selectedId: string };
    assertEquals(cleared.selectedId, "");
    const afterClear = JSON.parse(
      nodeRuntime.readTextFileSync(join(fixture.configDir, "settings.json")),
    ) as Record<string, unknown>;
    assert(
      !("appearance" in afterClear),
      "clearing must delete the sparse key",
    );
    assert(afterClear["core"] !== undefined);
  } finally {
    await fixture.host.close();
    await fixture.provider.close();
    nodeRuntime.removeSync(fixture.workDir, { recursive: true });
  }
});

test("the appearance and plugin projections share one plugin host state", async () => {
  const fixture = await setup();
  try {
    const session = await fixture.host.createSession({
      workDir: fixture.workDir,
    });
    await fixture.host.listSessionSkills({ sessionId: session.sessionId });
    const plugins = (await fixture.handler(
      "manage.plugins.list",
      {},
      fixture.signal,
    )) as {
      available: boolean;
      plugins: Array<{
        id: string;
        loaded: boolean;
        enabled: boolean;
        reason: string;
      }>;
    };
    assertEquals(plugins.available, true);
    const aurora = plugins.plugins.find((row) => row.id === "acme.aurora");
    assertEquals(aurora?.loaded, true);
    const incompatible = plugins.plugins.find(
      (row) => row.id === "client-only",
    );
    assertEquals(incompatible?.loaded, false);
    assert(incompatible?.reason.includes("incompatible DSH appearance plugin"));

    const appearance = (await fixture.handler(
      "manage.appearance.list",
      {},
      fixture.signal,
    )) as {
      themes: Array<{ id: string }>;
      incompatible: Array<{ pluginId: string; reason: string }>;
    };
    assert(appearance.themes.some((theme) => theme.id === "acme.aurora"));
    assertEquals(
      appearance.incompatible.find((row) => row.pluginId === "client-only")
        ?.reason,
      incompatible?.reason,
    );
  } finally {
    await fixture.host.close();
    await fixture.provider.close();
    nodeRuntime.removeSync(fixture.workDir, { recursive: true });
  }
});

test("a Core without the appearance controller reports unavailable and refuses writes", async () => {
  const settings = defaultSettings();
  const handler = createProductionCoreExtensionHandler(settings);
  const signal = new AbortController().signal;
  assertEquals(await handler("manage.appearance.list", {}, signal), {
    available: false,
    selectedId: "",
    themes: [],
    incompatible: [],
  });
  await assertRejects(
    () => handler("manage.appearance.set", { id: "x" }, signal),
    Error,
    "not available",
  );
  await assertRejects(
    () => handler("manage.appearance.resource", { themeId: "x" }, signal),
    Error,
    "not available",
  );
});
