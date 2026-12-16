// Tests for the conservative dsh declarative appearance adapter.
//
// The adapter only recognizes explicitly declared `dsh-theme` JSON resources;
// client-JavaScript-only dsh themes are reported as incompatible with a reason
// instead of being mounted as if they worked.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../../compat/assert.ts";
import { fromFileUrl, join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  DSH_APPEARANCE_INCOMPATIBLE_PREFIX,
  inspectDshAppearancePackage,
} from "./dsh_appearance.ts";
import { readPackage } from "./discovery.ts";
import { PluginLoader } from "./plugin_loader.ts";
import { testWithIsolatedConfig as test } from "../../test_helpers.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function writeDshPackage(options: {
  dsh?: Record<string, unknown>;
  keywords?: string[];
  peerDependencies?: Record<string, string>;
  theme?: Record<string, unknown>;
  wallpaper?: boolean;
  clientBundle?: string;
}): string {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-dsh-theme-" });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/dsh-theme-fixture",
        version: "1.2.0",
        type: "module",
        exports: {
          ".": "./index.mjs",
          ...(options.clientBundle === undefined
            ? {}
            : { "./client": { default: "./client.js" } }),
        },
        dsh: {
          bundle: { patch: "./cordis.patch.yml" },
          ...(options.dsh ?? {}),
        },
        ...(options.keywords === undefined
          ? {}
          : { keywords: options.keywords }),
        ...(options.peerDependencies === undefined
          ? {}
          : { peerDependencies: options.peerDependencies }),
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "cordis.patch.yml"),
    "- insert:\n    - id: dsh-theme-fixture\n      name: '@acme/dsh-theme-fixture'\n",
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    "export const name = 'dsh-theme-fixture';\nexport function apply() {}\n",
  );
  if (options.wallpaper === true) {
    nodeRuntime.mkdirSync(join(dir, "assets"), { recursive: true });
    nodeRuntime.writeFileSync(join(dir, "assets", "wall.png"), PNG_BYTES);
  }
  if (options.theme !== undefined) {
    nodeRuntime.writeTextFileSync(
      join(dir, "theme.dsh-theme.json"),
      `${JSON.stringify(options.theme, null, 2)}\n`,
    );
  }
  if (options.clientBundle !== undefined) {
    nodeRuntime.writeTextFileSync(join(dir, "client.js"), options.clientBundle);
  }
  return dir;
}

async function loadDirectory(dir: string): Promise<{
  loader: PluginLoader;
  state: string;
  reason: string;
}> {
  const discovered = readPackage(dir, "global");
  assert(discovered !== undefined, "package must be discovered");
  const loader = new PluginLoader({ isTrusted: () => true });
  const loaded = await loader.load({
    id: discovered.id,
    dir: discovered.dir,
    entry: discovered.entry,
    manifest: discovered.manifest,
    source: discovered.source,
    ...(discovered.cordisComponents === undefined
      ? {}
      : { cordisComponents: discovered.cordisComponents }),
  });
  return { loader, state: loaded.state, reason: loaded.reason };
}

test("a declared dsh-theme JSON is converted to an OpenSAC contribution", () => {
  const dir = writeDshPackage({
    dsh: { appearance: "./theme.dsh-theme.json" },
    keywords: ["dsh-plugin", "theme", "wallpaper"],
    theme: {
      format: "dsh-theme",
      version: 1,
      id: "aurora",
      name: "Aurora",
      description: "Night sky",
      colorScheme: "dark",
      tokens: {
        "--dsw-alias-bg-base": "#0d0b1e",
        "--dsw-alias-brand-primary": "#9f7aea",
        "--dsh-font-family-text": "Inter, sans-serif",
      },
      wallpaper: "assets/wall.png",
    },
    wallpaper: true,
  });
  try {
    const inspection = inspectDshAppearancePackage({
      dir,
      pluginId: "dsh-theme-fixture",
    });
    assert(inspection.isAppearancePlugin);
    assertEquals(inspection.incompatibleReasons, []);
    assertEquals(inspection.contributions.length, 1);
    const contribution = inspection.contributions[0]!;
    assertEquals(contribution.id, "dsh-theme-fixture.aurora");
    assertEquals(contribution.name, "Aurora");
    assertEquals(contribution.version, "1.2.0");
    assertEquals(contribution.themeType, "theme");
    assertEquals(contribution.modes, ["dark"]);
    assertEquals(contribution.variables, {
      dark: {
        "--osaw-alias-bg-base": "#0d0b1e",
        "--osaw-alias-brand-primary": "#9f7aea",
        "--osa-font-family-text": "Inter, sans-serif",
      },
    });
    assertEquals(contribution.wallpaper?.mediaType, "image/png");
    assertEquals(contribution.wallpaper?.bytes, PNG_BYTES.byteLength);
    assertEquals(contribution.compatibility?.format, "dsh-theme");
    assertEquals(contribution.compatibility?.formatVersion, "1");
    assertEquals(contribution.compatibility?.source, "@acme/dsh-theme-fixture");
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("the repository dsh-theme fixture converts through the same adapter", () => {
  const dir = fromFileUrl(
    new URL("../../../examples/dsh-theme-fixture/", import.meta.url),
  );
  const inspection = inspectDshAppearancePackage({
    dir,
    pluginId: "dsh-theme-fixture",
  });
  assert(inspection.isAppearancePlugin);
  assertEquals(inspection.incompatibleReasons, []);
  assertEquals(inspection.contributions[0]?.id, "dsh-theme-fixture.aurora-dsh");
  assert(
    inspection.contributions[0]?.variables?.dark?.["--osaw-alias-bg-base"] ===
      "#0d0b1e",
  );
});

test("unknown dsh-theme tokens and paths are rejected with a reason", () => {
  const dir = writeDshPackage({
    dsh: { appearance: "./theme.dsh-theme.json" },
    keywords: ["dsh-plugin", "theme"],
    theme: {
      format: "dsh-theme",
      version: 1,
      id: "bad",
      name: "Bad",
      colorScheme: "dark",
      tokens: { "--random-token": "#fff" },
    },
  });
  try {
    const inspection = inspectDshAppearancePackage({
      dir,
      pluginId: "dsh-theme-fixture",
    });
    assertEquals(inspection.contributions.length, 0);
    assert(inspection.incompatibleReasons.length > 0);
    assertStringIncludes(
      inspection.incompatibleReasons[0]!,
      DSH_APPEARANCE_INCOMPATIBLE_PREFIX,
    );
    assertStringIncludes(inspection.incompatibleReasons[0]!, "--random-token");
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a client-JavaScript dsh theme is rejected with a reason, never active", async () => {
  const dir = writeDshPackage({
    dsh: {
      client: {
        platform: "web",
        inject: ["@deepseek-ai/dsh-client-ui-theme"],
      },
    },
    keywords: ["dsh-plugin", "theme"],
  });
  try {
    const { loader, state, reason } = await loadDirectory(dir);
    try {
      assertEquals(state, "rejected");
      assertStringIncludes(reason, DSH_APPEARANCE_INCOMPATIBLE_PREFIX);
      assertStringIncludes(reason, "@deepseek-ai/dsh-client-ui-theme");
      assertEquals(loader.list()[0]?.state, "rejected");
      assertEquals(await loader.appearanceRegistrations(), []);
      assertEquals(loader.appearanceIncompatibilities(), [
        { pluginId: "dsh-theme-fixture", reason },
      ]);
    } finally {
      await loader.shutdown();
    }
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a client plugin that injects the theme service is not an appearance plugin", async () => {
  const dir = writeDshPackage({
    dsh: {
      client: {
        platform: "web",
        inject: [
          "@deepseek-ai/dsh-client-locale",
          "@deepseek-ai/dsh-client-ui-settings",
          "@deepseek-ai/dsh-client-ui-theme",
        ],
      },
    },
    keywords: ["dsh-plugin", "market"],
    clientBundle:
      'window.__ModuleLoader__.load({ id: "@acme/dsh-theme-fixture", factory: (require) => ({ apply() {} }) });\n',
  });
  try {
    const { loader, state, reason } = await loadDirectory(dir);
    try {
      assertEquals(state, "active", reason);
      assertEquals(loader.appearanceIncompatibilities(), []);
      assertEquals(await loader.appearanceRegistrations(), []);
    } finally {
      await loader.shutdown();
    }
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a theme-keyword package with a WebUI client bundle mounts instead of being rejected", async () => {
  const dir = writeDshPackage({
    dsh: {
      client: {
        platform: "web",
        inject: ["@deepseek-ai/dsh-client-ui-theme"],
      },
    },
    keywords: ["dsh-plugin", "theme"],
    clientBundle:
      'window.__ModuleLoader__.load({ id: "@acme/dsh-theme-fixture", factory: (require) => ({ apply() {} }) });\n',
  });
  try {
    const { loader, state, reason } = await loadDirectory(dir);
    try {
      assertEquals(state, "active", reason);
      assertEquals(loader.appearanceIncompatibilities(), []);
    } finally {
      await loader.shutdown();
    }
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("a declarative dsh theme mounts, registers, serves, and unloads", async () => {
  const dir = writeDshPackage({
    dsh: {
      appearance: "./theme.dsh-theme.json",
      client: { inject: ["@deepseek-ai/dsh-client-ui-theme"] },
    },
    keywords: ["dsh-plugin", "theme"],
    theme: {
      format: "dsh-theme",
      version: 1,
      id: "aurora",
      name: "Aurora",
      colorScheme: "dark",
      tokens: { "--dsw-alias-bg-base": "#0d0b1e" },
      wallpaper: "assets/wall.png",
    },
    wallpaper: true,
  });
  try {
    const { loader, state, reason } = await loadDirectory(dir);
    try {
      assertEquals(state, "active", reason);
      const registrations = await loader.appearanceRegistrations();
      assertEquals(
        registrations.map((entry) => entry.contribution.id),
        ["dsh-theme-fixture.aurora"],
      );
      assert(
        registrations[0]?.contribution.compatibility?.unsupported?.some(
          (item) => item.includes("@deepseek-ai/dsh-client-ui-theme"),
        ) === true,
        "the unsupported client half must stay visible as compatibility metadata",
      );
      const resource = await loader.appearanceResource(
        "dsh-theme-fixture.aurora",
        "wallpaper",
      );
      assertEquals(resource.mediaType, "image/png");
      await loader.release("dsh-theme-fixture");
      assertEquals(await loader.appearanceRegistrations(), []);
    } finally {
      await loader.shutdown();
    }
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
