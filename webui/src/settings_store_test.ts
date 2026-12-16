// Tests for the settings store (W4).
//
// The store's contract is that the Core owns the document: reads project it,
// writes are sparse patches, and the refreshed document the Core answers with is
// what the screen shows — never what the screen asked for. That last part is what
// keeps a project settings file able to override a global patch.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { test } from "#testing";
import { SettingsStore, type SettingsTransport } from "./settings-store.ts";
import type {
  CoreAppearanceResource,
  CoreAppearanceSnapshot,
  CorePluginEntry,
} from "./core-client.ts";

/** A transport that records the patches it was asked to apply. */
class FakeSettingsTransport implements SettingsTransport {
  document: Record<string, unknown> = {};
  providers: Array<{
    id: string;
    configured: boolean;
    isDefault: boolean;
    models: Array<{ id: string; name: string }>;
  }> = [];
  pluginEntries: CorePluginEntry[] = [];
  appearanceSnapshot: CoreAppearanceSnapshot = {
    available: true,
    selectedId: "",
    themes: [],
    incompatible: [],
  };
  appearancePatches: Array<{ id: string | null; enabled?: boolean }> = [];
  patches: Array<Record<string, unknown>> = [];
  /** When set, every call is refused the way an authenticated Core refuses. */
  refuseWith = "";
  /** When set, the plugin projection fails like a Core without the method. */
  failPlugins = false;

  async settings(): Promise<Record<string, unknown>> {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    return this.document;
  }

  async updateSettings(
    updates: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // An authenticated Core refuses the write exactly as it refuses the read.
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    this.patches.push(updates);
    // The Core answers with the effective document after the patch, which is
    // what a front end must render.
    this.document = { ...this.document, ...updates };
    return this.document;
  }

  async modelCatalog() {
    return this.providers;
  }

  async plugins(): Promise<CorePluginEntry[]> {
    if (this.failPlugins) throw new Error("method not found");
    return this.pluginEntries;
  }

  async appearances(): Promise<CoreAppearanceSnapshot> {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    return this.appearanceSnapshot;
  }

  async setAppearance(
    id: string | null,
    enabled = true,
  ): Promise<CoreAppearanceSnapshot> {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    this.appearancePatches.push({ id, enabled });
    this.appearanceSnapshot = {
      ...this.appearanceSnapshot,
      selectedId: enabled ? (id ?? "") : "",
      themes: this.appearanceSnapshot.themes.map((theme) => ({
        ...theme,
        selected: enabled && theme.id === id,
      })),
    };
    return this.appearanceSnapshot;
  }

  async fetchAppearanceResource(
    themeId: string,
    resource = "wallpaper",
  ): Promise<CoreAppearanceResource> {
    return {
      themeId,
      resource,
      mediaType: "image/png",
      bytes: 1,
      sha256: "a".repeat(64),
      contentBase64: "AA==",
    };
  }
}

function plugin(overrides: Partial<CorePluginEntry> = {}): CorePluginEntry {
  return {
    id: "acme.search",
    source: "global",
    path: "/plugins/acme.search",
    apiVersion: 1,
    contributes: ["tools"],
    hooks: [],
    trusted: true,
    enabled: true,
    loaded: true,
    reason: "",
    ...overrides,
  };
}

test("the settings store projects the document, the catalog, and the plugins", async () => {
  const transport = new FakeSettingsTransport();
  transport.document = { defaultProvider: "alpha", defaultModel: "alpha-1" };
  transport.providers = [
    {
      id: "alpha",
      configured: true,
      isDefault: true,
      models: [{ id: "alpha-1", name: "Alpha 1" }],
    },
  ];
  transport.pluginEntries = [plugin()];
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  const state = store.getState();
  assertEquals(state.document.defaultProvider, "alpha");
  assertEquals(state.providers[0]?.isDefault, true);
  assertEquals(state.plugins[0]?.loaded, true);
  assertEquals(state.loading, false);
});

test("a model change is one sparse patch of provider and model", async () => {
  const transport = new FakeSettingsTransport();
  transport.providers = [
    {
      id: "beta",
      configured: true,
      isDefault: false,
      models: [{ id: "beta-2", name: "Beta 2" }],
    },
  ];
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  await store.selectModel("beta", "beta-2");
  assertEquals(transport.patches, [
    { defaultProvider: "beta", defaultModel: "beta-2" },
  ]);
  // The refreshed document is what the screen renders.
  assertEquals(store.getState().document.defaultModel, "beta-2");
  assertEquals(store.getState().saving, false);
});

test("a mode change patches only the mode field", async () => {
  const transport = new FakeSettingsTransport();
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  await store.selectMode("plan");
  assertEquals(transport.patches, [{ defaultMode: "plan" }]);
  assertEquals(store.getState().document.defaultMode, "plan");
});

test("an untrusted plugin is projected as not loaded, with its reason", async () => {
  const transport = new FakeSettingsTransport();
  transport.pluginEntries = [
    plugin({
      id: "acme.untrusted",
      trusted: false,
      loaded: false,
      reason: "plugin is not trusted",
    }),
  ];
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  const row = store.getState().plugins[0];
  assertEquals(row?.trusted, false);
  assertEquals(row?.loaded, false);
  assertEquals(row?.reason, "plugin is not trusted");
});

test("a Core without the plugin method has no plugin panel and no error", async () => {
  const transport = new FakeSettingsTransport();
  transport.failPlugins = true;
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  assertEquals(store.getState().plugins, []);
  assertEquals(store.getState().error, "");
});

test("a refused read is a password prompt; a refused patch is too", async () => {
  const transport = new FakeSettingsTransport();
  transport.refuseWith = "401";
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  assertEquals(store.getState().needsPassword, true);
  await store.selectMode("agent");
  assertEquals(store.getState().needsPassword, true);
  assertEquals(store.getState().error, "");
  // Nothing was written while the Core was refusing the client.
  assertEquals(transport.patches, []);
});

test("a failing catalog leaves the document readable", async () => {
  const transport = new FakeSettingsTransport();
  transport.document = { defaultProvider: "alpha" };
  const broken = new SettingsStore({
    transport: {
      settings: () => transport.settings(),
      updateSettings: (updates) => transport.updateSettings(updates),
      modelCatalog: async () => {
        throw new Error("catalog unavailable");
      },
      plugins: async () => [],
      appearances: async () => ({
        available: false,
        selectedId: "",
        themes: [],
        incompatible: [],
      }),
      setAppearance: async () => ({
        available: false,
        selectedId: "",
        themes: [],
        incompatible: [],
      }),
      fetchAppearanceResource: async () => {
        throw new Error("appearance resource unavailable");
      },
    },
    workDir: "/work",
  });
  await broken.load();
  assertEquals(broken.getState().document.defaultProvider, "alpha");
  assertEquals(broken.getState().providers, []);
  assert(broken.getState().error === "");
});

test("the settings store projects and selects appearance themes", async () => {
  const transport = new FakeSettingsTransport();
  const theme = {
    id: "acme.aurora",
    name: "Aurora",
    description: "Night sky",
    version: "1.0.0",
    pluginId: "acme.aurora",
    source: "global",
    targets: ["webui"],
    themeType: "theme",
    modes: ["light", "dark", "system"],
    variables: {
      light: { "--osaw-alias-bg-base": "#ffffff" },
      dark: { "--osaw-alias-bg-base": "#0d0b1e" },
    },
    wallpaper: { mediaType: "image/png", bytes: 3 },
    selected: false,
  };
  transport.appearanceSnapshot = {
    available: true,
    selectedId: "",
    themes: [theme],
    incompatible: [{ pluginId: "client-only", reason: "needs DSH client" }],
  };
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  assertEquals(store.getState().appearance.available, true);
  assertEquals(store.getState().appearance.themes[0]?.id, "acme.aurora");
  assertEquals(
    store.getState().appearance.incompatible[0]?.pluginId,
    "client-only",
  );

  await store.selectAppearance("acme.aurora");
  assertEquals(transport.appearancePatches, [
    { id: "acme.aurora", enabled: true },
  ]);
  assertEquals(store.getState().appearance.selectedId, "acme.aurora");
  assertEquals(store.getState().appearance.themes[0]?.selected, true);

  await store.selectAppearance(null);
  assertEquals(transport.appearancePatches, [
    { id: "acme.aurora", enabled: true },
    { id: null, enabled: true },
  ]);
  assertEquals(store.getState().appearance.selectedId, "");

  const wallpaper = await store.loadWallpaper("acme.aurora");
  assertEquals(wallpaper.mediaType, "image/png");
  assertEquals(wallpaper.contentBase64, "AA==");
});

test("an unavailable appearance projection leaves the document readable", async () => {
  const transport = new FakeSettingsTransport();
  transport.document = { defaultProvider: "alpha" };
  transport.appearances = async () => {
    throw new Error("method not found");
  };
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  assertEquals(store.getState().document.defaultProvider, "alpha");
  assertEquals(store.getState().appearance.available, false);
  assertEquals(store.getState().appearance.themes, []);
  assertEquals(store.getState().error, "");
});

test("enabling web search preserves the existing webSearch block", async () => {
  const transport = new FakeSettingsTransport();
  transport.document = {
    webSearch: { enabled: false, provider: "deepseek-openai", model: "x" },
  };
  const store = new SettingsStore({ transport, workDir: "/work" });
  await store.load();
  await store.setWebSearchEnabled(true);
  assertEquals(transport.patches, [
    {
      webSearch: {
        enabled: true,
        provider: "deepseek-openai",
        model: "x",
      },
    },
  ]);
  assertEquals(
    (store.getState().document["webSearch"] as Record<string, unknown>)[
      "enabled"
    ],
    true,
  );
});
