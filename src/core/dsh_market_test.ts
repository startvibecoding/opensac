// Core projection tests for the read-only dshmarket catalog.
//
// The catalog is a discovery source only: search returns a safe, bounded
// projection, install forwards the catalog entry's npm package to the existing
// OpenSAC installer, and no local catalog path or raw DSH command leaks.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  defaultSettings,
  saveGlobalSettingsPatch,
  type Settings,
} from "../config/settings.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreExtensionHandler,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";
import { createPluginHostProvider } from "../agentruntime/plugin/bootstrap.ts";
import { createAppearanceController } from "../agentruntime/plugin/appearance_controller.ts";
import {
  createDshMarketController,
  type DshMarketController,
} from "../agentruntime/plugin/dsh_market.ts";
import type { PluginInstallResult } from "../agentruntime/plugin/management.ts";
import { SOURCE_ACP } from "../agentruntime/source.ts";
import type { CoreRuntimeHost } from "./runtime.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

function writeCatalog(plugins: unknown[]): string {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-core-market-" });
  const file = join(dir, "plugins.json");
  nodeRuntime.writeTextFileSync(
    file,
    `${JSON.stringify(
      {
        updated: "2026-12-15",
        categories: {
          theme: { en: "Themes & Appearance", zh: "主题与外观" },
        },
        plugins,
      },
      null,
      2,
    )}\n`,
  );
  return file;
}

function writeScriptedSettings(catalogFile: string, workDir: string): Settings {
  const settings = defaultSettings();
  settings.sessionDir = join(workDir, "sessions");
  settings.dshMarket = { catalogFile };
  saveGlobalSettingsPatch({
    dshMarket: { catalogFile },
    sessionDir: settings.sessionDir,
  });
  return settings;
}

test("Core dshmarket search is bounded and hides catalog paths", async () => {
  const catalogFile = writeCatalog([
    {
      name: "dsh-theme-holo",
      owner: "1015677515",
      category: "theme",
      description: { en: "Holo theme" },
      npm: "dsh-theme-holo",
      stars: 26,
      install: "dsh plugin --profile web add dsh-theme-holo",
    },
    {
      name: "dsh-neo-skin",
      owner: "0nt-one",
      category: "theme",
      description: { en: "Skin" },
      npm: null,
      stars: 20,
      install: "dsh plugin --profile web add github:0nt-one/dsh-neo-skin",
    },
  ]);
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-core-market-work-",
  });
  const settings = writeScriptedSettings(catalogFile, workDir);
  const provider = createPluginHostProvider({ workDir, settings });
  const appearanceController = createAppearanceController({
    settings,
    pluginHost: provider,
  });
  const market = createDshMarketController({ settings });
  const hostRef: { current?: CoreRuntimeHost } = {};
  const handler = createProductionCoreExtensionHandler(settings, {
    pluginProjection: async () => (await hostRef.current?.plugins?.()) ?? [],
    appearanceController,
    dshMarket: market,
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
  const signal = new AbortController().signal;
  try {
    const result = (await handler(
      "manage.dshmarket.search",
      { query: "theme", category: "theme", limit: 1 },
      signal,
    )) as {
      available: boolean;
      source: { kind: string; label: string } | null;
      catalogCount: number;
      matched: number;
      limit: number;
      entries: Array<{
        name: string;
        installable: boolean;
        installSource: string | null;
      }>;
    };
    assertEquals(result.available, true);
    assertEquals(result.source?.kind, "file");
    assertEquals(result.catalogCount, 2);
    assertEquals(result.matched, 2);
    assertEquals(result.limit, 1);
    assertEquals(result.entries.length, 1);
    assertEquals(result.entries[0]?.name, "dsh-theme-holo");
    assertEquals(result.entries[0]?.installable, true);
    assertEquals(result.entries[0]?.installSource, "dsh-theme-holo");
    const serialized = JSON.stringify(result);
    assert(!serialized.includes(catalogFile));
    assert(!serialized.includes("dsh plugin --profile"));

    await assertRejects(
      () => handler("manage.dshmarket.search", { query: 42 }, signal),
      Error,
      "query must be a string",
    );
    await assertRejects(
      () => handler("manage.dshmarket.search", { limit: "2" }, signal),
      Error,
      "limit must be a number",
    );
  } finally {
    await host.close();
    await provider.close();
    nodeRuntime.removeSync(workDir, { recursive: true });
    nodeRuntime.removeSync(join(catalogFile, ".."), { recursive: true });
  }
});

test("Core dshmarket install forwards to the existing install path", async () => {
  const catalogFile = writeCatalog([
    {
      name: "dsh-theme-holo",
      owner: "1015677515",
      category: "theme",
      npm: "dsh-theme-holo",
      install: "dsh plugin --profile web add dsh-theme-holo",
    },
  ]);
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-core-market-install-",
  });
  const settings = writeScriptedSettings(catalogFile, workDir);
  const installed: string[] = [];
  const fakeResult: PluginInstallResult = {
    installed: "dsh-theme-holo",
    path: "/tmp/plugins/dsh-theme-holo",
    entry: "/tmp/plugins/dsh-theme-holo/index.js",
    apiVersion: 1,
    contributes: ["cordis"],
    source: "npm",
    origin: "dsh-theme-holo",
    package: "dsh-theme-holo",
  };
  const market: DshMarketController = createDshMarketController({
    settings,
    installPlugin: (spec) => {
      installed.push(spec);
      return fakeResult;
    },
  });
  const handler = createProductionCoreExtensionHandler(settings, {
    dshMarket: market,
  });
  const signal = new AbortController().signal;
  try {
    const result = (await handler(
      "manage.dshmarket.install",
      { name: "dsh-theme-holo" },
      signal,
    )) as { installed: string; market: { npm: string | null } };
    assertEquals(installed, ["dsh-theme-holo"]);
    assertEquals(result.installed, "dsh-theme-holo");
    assertEquals(result.market.npm, "dsh-theme-holo");
    await assertRejects(
      () => handler("manage.dshmarket.install", {}, signal),
      Error,
      "name or npm is required",
    );
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
    nodeRuntime.removeSync(join(catalogFile, ".."), { recursive: true });
  }
});

test("Core without a dshmarket controller reports unavailable and refuses install", async () => {
  const settings = defaultSettings();
  const handler = createProductionCoreExtensionHandler(settings);
  const signal = new AbortController().signal;
  const search = (await handler("manage.dshmarket.search", {}, signal)) as {
    available: boolean;
    entries: unknown[];
  };
  assertEquals(search.available, false);
  assertEquals(search.entries, []);
  await assertRejects(
    () => handler("manage.dshmarket.install", { name: "x" }, signal),
    Error,
    "not available",
  );
  assertStringIncludes(
    "dshmarket is not available in the Core Runtime",
    "not available",
  );
});
