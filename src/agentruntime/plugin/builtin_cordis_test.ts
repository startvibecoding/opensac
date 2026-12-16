// Tests for the compiled-in plugin modules as standard dsh Cordis plugins.
//
// Every built-in capability is a real Cordis plugin: it declares `name`,
// `inject`, and `apply(ctx)`, mounts on the one PluginHost, and registers its
// capability through a reversible effect. Unloading the host removes every
// registration.

import { assert, assertEquals } from "../../compat/assert.ts";
import { PluginLoader } from "./plugin_loader.ts";
import { BUILTIN_CORDIS_COMPONENTS } from "./builtin_cordis.ts";
import { BROWSER_PLUGIN_ID } from "../../browser/plugin.ts";
import { CONTEXT_FILES_PLUGIN_ID } from "../../contextfiles/plugin.ts";
import { COMPACTION_PLUGIN_ID } from "../../context/compaction_plugin.ts";
import { CORE_TOOLS_PLUGIN_ID } from "../../tools/core_tools_plugin.ts";
import { PLAN_PLUGIN_ID } from "../../tools/plan.ts";
import { WEB_TOOLS_PLUGIN_ID } from "../../web/plugin.ts";
import { IMAGE_GENERATION_PLUGIN_ID } from "../../tools/image_generation.ts";
import { ARTIFACT_PLUGIN_ID } from "../artifact_plugin.ts";
import { CRON_PLUGIN_ID } from "../../cron/plugin.ts";
import { SKILLS_PLUGIN_ID } from "../../skills/plugin.ts";
import { BUILTIN_PROVIDER_PLUGIN_ID } from "../../provider/builtin_plugin.ts";
import { test } from "#testing";

test("every built-in capability is a standard Cordis plugin module", () => {
  const ids = BUILTIN_CORDIS_COMPONENTS.map((entry) => entry.id);
  assertEquals(ids, [
    BUILTIN_PROVIDER_PLUGIN_ID,
    CONTEXT_FILES_PLUGIN_ID,
    COMPACTION_PLUGIN_ID,
    CORE_TOOLS_PLUGIN_ID,
    PLAN_PLUGIN_ID,
    WEB_TOOLS_PLUGIN_ID,
    BROWSER_PLUGIN_ID,
    IMAGE_GENERATION_PLUGIN_ID,
    ARTIFACT_PLUGIN_ID,
    CRON_PLUGIN_ID,
    SKILLS_PLUGIN_ID,
  ]);
  for (const entry of BUILTIN_CORDIS_COMPONENTS) {
    const component = entry.component as unknown as Record<string, unknown>;
    assertEquals(component["name"], entry.id);
    assertEquals(typeof component["apply"], "function");
    assert(
      Array.isArray(component["inject"]) &&
        (component["inject"] as unknown[]).includes("opensacCapabilities"),
      `${entry.id} must inject opensacCapabilities`,
    );
  }
});

test("built-in plugins mount on the host and unload with it", async () => {
  const host = new PluginLoader({ builtins: true, isTrusted: () => true });
  try {
    await host.ready();
    assertEquals(
      host.capabilityContributions().map((entry) => entry.id),
      BUILTIN_CORDIS_COMPONENTS.map((entry) => entry.id),
    );
    assertEquals(
      host.builtinRegistryContributions().map((entry) => entry.id),
      [PLAN_PLUGIN_ID, BROWSER_PLUGIN_ID],
    );
    assertEquals(
      host.builtinContextContributions().map((entry) => entry.id),
      [CONTEXT_FILES_PLUGIN_ID],
    );
    assertEquals(
      host.builtinCompactionContributions().map((entry) => entry.id),
      [COMPACTION_PLUGIN_ID],
    );
    assert(
      host.service("opensacCapabilities") !== undefined,
      "the capability service must be provided on the host",
    );
  } finally {
    await host.shutdown();
  }
  assertEquals(host.capabilityContributions(), []);
  assertEquals(host.builtinRegistryContributions(), []);
  assertEquals(host.builtinContextContributions(), []);
  assertEquals(host.builtinCompactionContributions(), []);
});
