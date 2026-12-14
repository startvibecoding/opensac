// Tests for the read-only dshmarket catalog adapter.
//
// All tests use a local catalog fixture or an injected fetch; none touches the
// network or the developer's real config directory.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { defaultSettings } from "../../config/settings.ts";
import {
  createDshMarketController,
  DSH_MARKET_CATALOG_URL,
  type DshMarketEntryView,
  type DshMarketSearchResult,
} from "./dsh_market.ts";
import type { PluginInstallResult } from "./management.ts";
import { testWithIsolatedConfig as test } from "../../test_helpers.ts";

function writeCatalog(plugins: unknown[]): string {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-dshmarket-" });
  const file = join(dir, "plugins.json");
  nodeRuntime.writeTextFileSync(
    file,
    `${JSON.stringify(
      {
        name: "fixture-market",
        updated: "2026-12-15",
        categories: {
          theme: { en: "Themes & Appearance", zh: "主题与外观" },
          tools: { en: "Tools", zh: "工具" },
        },
        plugins,
      },
      null,
      2,
    )}\n`,
  );
  return file;
}

const FIXTURE_PLUGINS = [
  {
    name: "dsh-theme-holo",
    owner: "1015677515",
    url: "https://github.com/1015677515/dsh-theme-holo",
    category: "theme",
    description: {
      en: "Warm light and dark theme with a wallpaper.",
      zh: "暖色明暗主题与壁纸。",
    },
    npm: "dsh-theme-holo",
    version: "1.0.11",
    stars: 26,
    downloads: 1200,
    install: "dsh plugin --profile web add dsh-theme-holo",
  },
  {
    name: "dsh-neo-skin",
    owner: "0nt-one",
    url: "https://github.com/0nt-one/dsh-neo-skin",
    category: ["theme", "ui"],
    description: "Neumorphism skin",
    npm: null,
    stars: 20,
    downloads: 80,
    install: "dsh plugin --profile web add github:0nt-one/dsh-neo-skin",
    icon: "javascript:alert(1)",
    page: "file:///etc/passwd",
  },
  {
    name: "dsh-wallpaper",
    owner: "1020252969",
    url: "https://github.com/1020252969/dsh-wallpaper",
    category: "theme",
    description: { en: "Wallpaper backgrounds" },
    npm: "dsh-shell-wallpaper",
    version: "0.4.4",
    stars: 5,
    downloads: 50,
  },
  {
    name: "dsh-helper",
    owner: "someone",
    url: "https://example.test/helper",
    category: "tools",
    description: { en: "A tool plugin" },
    npm: "dsh-helper",
  },
  { name: "", owner: "invalid" },
  { name: "missing-category", owner: "invalid" },
];

function fixtureSettings(file: string) {
  const settings = defaultSettings();
  settings.dshMarket = { catalogFile: file };
  return settings;
}

test("search normalizes the catalog, filters, sorts, and pages", async () => {
  const file = writeCatalog(FIXTURE_PLUGINS);
  const dir = join(file, "..");
  try {
    const controller = createDshMarketController({
      settings: fixtureSettings(file),
    });
    const all = await controller.search({ category: "theme" });
    assertEquals(all.available, true);
    assertEquals(all.source?.kind, "file");
    assertEquals(all.source?.label, "plugins.json");
    assertEquals(all.updated, "2026-12-15");
    assertEquals(all.catalogCount, 4);
    assertEquals(all.matched, 3);
    assertEquals(
      all.entries.map((entry) => entry.name),
      ["dsh-theme-holo", "dsh-neo-skin", "dsh-wallpaper"],
    );
    const holo = all.entries[0]!;
    assertEquals(holo.npm, "dsh-theme-holo");
    assertEquals(holo.installable, true);
    assertEquals(holo.installSource, "dsh-theme-holo");
    assertEquals(holo.installReason, "");
    assertEquals(holo.categories, ["theme"]);
    assertEquals(
      holo.description.en,
      "Warm light and dark theme with a wallpaper.",
    );
    const neo = all.entries[1]!;
    assertEquals(neo.installable, false);
    assertEquals(neo.installSource, null);
    assertStringIncludes(neo.installReason, "no npm package");
    assertEquals(neo.icon, null);
    assertEquals(neo.page, null);
    assertEquals(neo.categories, ["theme", "ui"]);
    assertEquals(all.categories["theme"]?.zh, "主题与外观");

    const paged = await controller.search({
      category: "theme",
      limit: 2,
      offset: 1,
    });
    assertEquals(
      paged.entries.map((entry) => entry.name),
      ["dsh-neo-skin", "dsh-wallpaper"],
    );
    assertEquals(paged.matched, 3);

    const query = await controller.search({ query: "holo wallpaper" });
    assertEquals(query.matched, 1);
    assertEquals(query.entries[0]?.name, "dsh-theme-holo");
    const tool = await controller.search({ query: "tool" });
    assertEquals(tool.entries[0]?.name, "dsh-helper");

    // The local catalog path never leaks into the projection.
    assert(!JSON.stringify(all).includes(dir));
    assert(!JSON.stringify(all).includes(file));
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a disabled catalog source is unavailable and refuses installation", async () => {
  const settings = defaultSettings();
  settings.dshMarket = { enabled: false };
  const controller = createDshMarketController({ settings });
  const result = await controller.search({});
  assertEquals(result.available, false);
  assertEquals(result.entries, []);
  assertEquals(result.source, null);
  await assertRejects(
    () => controller.install({ name: "dsh-theme-holo" }),
    Error,
    "disabled",
  );
});

test("a URL catalog is cached, refreshed explicitly, and validates its URL", async () => {
  const body = JSON.stringify({ updated: "today", plugins: FIXTURE_PLUGINS });
  let calls = 0;
  let clock = 1000;
  const controller = createDshMarketController({
    settings: (() => {
      const settings = defaultSettings();
      settings.dshMarket = { catalogUrl: "https://example.test/plugins.json" };
      return settings;
    })(),
    fetch: async (url) => {
      calls += 1;
      assertEquals(String(url), "https://example.test/plugins.json");
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    now: () => clock,
    cacheTtlMs: 1000,
  });
  await controller.search({});
  await controller.search({});
  assertEquals(calls, 1);
  clock = 2500;
  await controller.search({});
  assertEquals(calls, 2);
  await controller.search({ refresh: true });
  assertEquals(calls, 3);

  const bad = defaultSettings();
  bad.dshMarket = { catalogUrl: "https://user:secret@example.test/catalog" };
  await assertRejects(
    () => createDshMarketController({ settings: bad }).search({}),
    Error,
    "credentials",
  );
  const badProtocol = defaultSettings();
  badProtocol.dshMarket = { catalogUrl: "file:///etc/plugins.json" };
  await assertRejects(
    () => createDshMarketController({ settings: badProtocol }).search({}),
    Error,
    "http or https",
  );
  assertEquals(
    DSH_MARKET_CATALOG_URL,
    "https://awesome-dsh-plugin.com/plugins.json",
  );
});

test("install forwards only the npm package to the existing installer", async () => {
  const file = writeCatalog(FIXTURE_PLUGINS);
  const dir = join(file, "..");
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
  try {
    const controller = createDshMarketController({
      settings: fixtureSettings(file),
      installPlugin: (spec) => {
        installed.push(spec);
        return fakeResult;
      },
    });
    const result = await controller.install({ name: "dsh-theme-holo" });
    assertEquals(installed, ["dsh-theme-holo"]);
    assertEquals(result.installed, "dsh-theme-holo");
    assertEquals(result.market.id, "1015677515/dsh-theme-holo");
    assertEquals(result.market.npm, "dsh-theme-holo");

    await assertRejects(
      () => controller.install({ name: "dsh-neo-skin" }),
      Error,
      "not installable",
    );
    await assertRejects(
      () => controller.install({ name: "missing" }),
      Error,
      "not found",
    );
    await assertRejects(
      () => controller.install({}),
      Error,
      "name or npm is required",
    );
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a deprecated entry is refused with its replacement named", async () => {
  const file = writeCatalog([
    {
      name: "old-theme",
      owner: "acme",
      category: "theme",
      npm: "old-theme",
      deprecated: true,
      replacement: "new-theme",
    },
  ]);
  const dir = join(file, "..");
  try {
    const controller = createDshMarketController({
      settings: fixtureSettings(file),
      installPlugin: () => {
        throw new Error("must not install a deprecated entry");
      },
    });
    await assertRejects(
      () => controller.install({ name: "old-theme" }),
      Error,
      "deprecated; replacement: new-theme",
    );
    const entries = (await controller.search({})) as DshMarketSearchResult;
    assertEquals(entries.entries[0]?.deprecated, true);
    assertEquals(entries.entries[0]?.replacement, "new-theme");
    const entry: DshMarketEntryView | undefined = entries.entries[0];
    assert(entry !== undefined);
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
