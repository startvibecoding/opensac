// Cross-entry appearance state check.
//
// The Core host (serving TUI and CLI) and the ACP bridge both load plugins
// through the shared bootstrap and read the same settings.json selection. This
// test keeps that a single source of truth: one appearance contribution, one
// plugin state, one sparse `appearance` field.

import { assert, assertEquals } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  loadSettingsFor,
  saveGlobalSettingsPatch,
  defaultSettings,
} from "../../config/settings.ts";
import { loadPluginsForHost } from "./bootstrap.ts";
import { createAppearanceController } from "./appearance_controller.ts";
import { testWithIsolatedConfig as test } from "../../test_helpers.ts";

function writeAppearanceFixture(workDir: string): void {
  const packageDir = join(workDir, ".opensac", "plugins", "acme.shared-theme");
  nodeRuntime.mkdirSync(packageDir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/opensac-shared-theme",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: "acme.shared-theme",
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
    join(packageDir, "plugin.ts"),
    [
      "export function register(ctx) {",
      "  ctx.appearance.contribute({",
      "    contractVersion: 1,",
      "    id: 'acme.shared-theme.aurora',",
      "    name: 'Shared Aurora',",
      "    version: '1.0.0',",
      "    targets: ['webui'],",
      "    themeType: 'palette',",
      "    modes: ['light', 'dark', 'system'],",
      "    colors: {",
      "      light: { background: '#ffffff' },",
      "      dark: { background: '#0d0b1e' },",
      "    },",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
}

test("Core and ACP hosts project the same appearance and settings source", async () => {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-appearance-shared-",
  });
  try {
    writeAppearanceFixture(workDir);
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const core = await loadPluginsForHost({
      workDir,
      settings,
      isTrusted: () => true,
    });
    const acp = await loadPluginsForHost({
      workDir,
      settings,
      isTrusted: () => true,
    });
    try {
      const coreAppearances = await core.host.appearanceRegistrations();
      const acpAppearances = await acp.host.appearanceRegistrations();
      assertEquals(
        coreAppearances.map((entry) => entry.contribution.id),
        ["acme.shared-theme.aurora"],
      );
      assertEquals(
        acpAppearances.map((entry) => entry.contribution.id),
        coreAppearances.map((entry) => entry.contribution.id),
      );
      assertEquals(coreAppearances[0]?.variables, acpAppearances[0]?.variables);
      assertEquals(
        core.host.list().map((plugin) => [plugin.id, plugin.state]),
        acp.host.list().map((plugin) => [plugin.id, plugin.state]),
      );

      const controller = createAppearanceController({
        settings,
        pluginHost: {
          get: async () => core.host,
          close: async () => {},
        },
      });
      await controller.set({ id: "acme.shared-theme.aurora" });
      // TUI/CLI/ACP settings readers all read this one sparse field.
      assertEquals(
        loadSettingsFor(workDir).appearance,
        "acme.shared-theme.aurora",
      );
      assert(
        JSON.stringify(
          JSON.parse(
            nodeRuntime.readTextFileSync(
              join(nodeRuntime.env.get("OPENSAC_DIR") ?? "", "settings.json"),
            ),
          ),
        ).includes("acme.shared-theme.aurora"),
      );
      await controller.set({ id: null });
      assertEquals(loadSettingsFor(workDir).appearance, undefined);
      saveGlobalSettingsPatch({ appearance: null });
    } finally {
      await core.host.shutdown();
      await acp.host.shutdown();
    }
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});
