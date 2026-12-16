// Tests for the built-in plugin layer (proposal §6.4 item 1).
//
// The load-bearing claim is that this table is a *projection*, not a second
// source of truth: every `enabled` here must agree with the reader the Runtime
// itself consults. A hardcoded `true` would keep a disabled capability listed as
// running, which is exactly the drift this file exists to prevent.

import { assert, assertEquals } from "../../compat/assert.ts";
import {
  defaultProviderConfigsAll,
  defaultSettings,
} from "../../config/settings.ts";
import { BROWSER_TOOL_CONTRIBUTION } from "../../browser/mod.ts";
import { BROWSER_PLUGIN_ID } from "../../browser/plugin.ts";
import { CRON_PLUGIN_ID } from "../../cron/plugin.ts";
import {
  CONTEXT_FILES_CONTRIBUTION,
  CONTEXT_FILES_PLUGIN_ID,
} from "../../contextfiles/plugin.ts";
import { ARTIFACT_PLUGIN_ID } from "../artifact_plugin.ts";
import {
  IMAGE_GENERATION_PLUGIN_ID,
  createImageGenerationContribution,
} from "../../tools/image_generation.ts";
import { PLAN_PLUGIN_ID, PLAN_TOOL_CONTRIBUTION } from "../../tools/plan.ts";
import {
  createWebToolsContribution,
  WEB_TOOLS_PLUGIN_ID,
} from "../../web/plugin.ts";
import { SKILLS_PLUGIN_ID } from "../../skills/plugin.ts";
import {
  COMPACTION_PLUGIN_ID,
  COMPACTION_PLUGIN,
} from "../../context/compaction_plugin.ts";
import { BUILTIN_COMPACTION_CONTRIBUTION } from "../../context/compaction_contribution.ts";
import { createSkillRefContribution } from "../../tools/skill_ref.ts";
import { createRegistry } from "../../tools/tool.ts";
import {
  BUILTIN_PLUGIN_API_VERSION,
  builtinPlugins,
  CORE_TOOL_NAMES,
} from "./builtin.ts";
import {
  BUILTIN_PROVIDER_PLUGIN_ID,
  builtinProviderIds,
} from "../../provider/builtin_plugin.ts";
import { test } from "#testing";

/** The ids every build advertises, in install order. */
const ALWAYS_INSTALLED = ["builtin:core-tools", "builtin:skills"];

test("the always-installed capabilities are listed and enabled", () => {
  const rows = builtinPlugins(defaultSettings());
  for (const id of ALWAYS_INSTALLED) {
    const row = rows.find((entry) => entry.id === id);
    assert(row !== undefined, `missing built-in: ${id}`);
    assertEquals(row.enabled, true, `${id} is unconditional`);
    assertEquals(
      [...row.contributes],
      id === "builtin:skills" ? ["skills"] : ["tools"],
    );
  }
});

test("all default providers are one enabled built-in plugin", () => {
  const rows = builtinPlugins(defaultSettings());
  const providerRows = rows.filter((row) =>
    row.contributes.includes("providers"),
  );
  assertEquals(providerRows.length, 1);
  assertEquals(providerRows[0]?.id, BUILTIN_PROVIDER_PLUGIN_ID);
  assertEquals(providerRows[0]?.enabled, true);
  assertEquals(
    builtinProviderIds(),
    Object.keys(defaultProviderConfigsAll()).sort(),
    "the built-in provider plugin must cover the complete default catalog",
  );
  assert(providerRows[0]?.reason.includes("default provider presets"));
});

test("plan and image generation use their named plugin contributions", () => {
  const rows = builtinPlugins(defaultSettings());
  assertEquals(rows.find((row) => row.id === PLAN_PLUGIN_ID)?.contributes, [
    "tools",
  ]);
  assertEquals(
    rows.find((row) => row.id === IMAGE_GENERATION_PLUGIN_ID)?.contributes,
    ["tools"],
  );
  assertEquals(PLAN_TOOL_CONTRIBUTION.id, PLAN_PLUGIN_ID);
  assertEquals(
    createImageGenerationContribution(defaultSettings()).id,
    IMAGE_GENERATION_PLUGIN_ID,
  );
});

test("artifact and skills keep Runtime-owned lifecycles behind plugin ids", () => {
  const rows = builtinPlugins(defaultSettings());
  assertEquals(rows.find((row) => row.id === ARTIFACT_PLUGIN_ID)?.contributes, [
    "artifacts",
  ]);
  assertEquals(rows.find((row) => row.id === SKILLS_PLUGIN_ID)?.contributes, [
    "skills",
  ]);
});

test("context files and skill_ref use their builtin contribution doors", () => {
  const settings = defaultSettings();
  assertEquals(
    builtinPlugins(settings).find((row) => row.id === CONTEXT_FILES_PLUGIN_ID)
      ?.enabled,
    true,
  );
  settings.contextFiles = { enabled: false };
  assertEquals(
    builtinPlugins(settings).find((row) => row.id === CONTEXT_FILES_PLUGIN_ID)
      ?.enabled,
    false,
  );
  assertEquals(CONTEXT_FILES_CONTRIBUTION.build(settings, "/tmp"), "");
  assertEquals(createSkillRefContribution({} as never).id, SKILLS_PLUGIN_ID);
});

test("the browser row names the contribution id the Runtime installs", () => {
  const rows = builtinPlugins(defaultSettings());
  const browser = rows.find(
    (entry) => entry.id === BROWSER_TOOL_CONTRIBUTION.id,
  );
  // The list and the registry cannot drift: the id is the same constant the
  // contribution door registers under.
  assert(browser !== undefined, "the browser capability must be listed");
  assertEquals(BROWSER_TOOL_CONTRIBUTION.id, BROWSER_PLUGIN_ID);
  // A session capability, not a settings field: off until a session turns it on.
  assertEquals(browser.enabled, false);
  // A resident session's snapshot is the only honest source for it.
  const enabled = builtinPlugins(defaultSettings(), {
    capabilities: { browser: true },
  });
  assertEquals(
    enabled.find((entry) => entry.id === "builtin:browser")?.enabled,
    true,
  );
});

test("cron is one always-enabled built-in plugin", () => {
  const rows = builtinPlugins(defaultSettings()).filter((row) =>
    row.contributes.includes("cron"),
  );
  assertEquals(rows.length, 1);
  assertEquals(rows[0]?.id, CRON_PLUGIN_ID);
  assertEquals(rows[0]?.enabled, true);
  assert(rows[0]?.reason.includes("Runtime-owned scheduler"));
});

test("enablement follows settings.json, not a local default", () => {
  const settings = defaultSettings();
  settings.enablePlanTool = false;
  settings.enableArtifact = false;
  const off = builtinPlugins(settings);
  assertEquals(
    off.find((entry) => entry.id === "builtin:plan-tool")?.enabled,
    false,
  );
  assertEquals(
    off.find((entry) => entry.id === "builtin:artifact")?.enabled,
    false,
  );

  settings.enablePlanTool = true;
  settings.enableArtifact = true;
  const on = builtinPlugins(settings);
  assertEquals(
    on.find((entry) => entry.id === "builtin:plan-tool")?.enabled,
    true,
  );
  assertEquals(
    on.find((entry) => entry.id === "builtin:artifact")?.enabled,
    true,
  );
});

test("the core tool row names the registry's actual defaults", () => {
  // The row is a projection, so its copy of the tool set must not drift from
  // the registry that installs it. `registerDefaultsWithPlanTool(true)` with no
  // SkillsManager is exactly `CORE_TOOL_NAMES` in install order.
  const registry = createRegistry("/tmp/opensac-builtin-test", undefined);
  registry.registerDefaultsWithPlanTool(true);
  assertEquals(
    registry.all().map((tool) => tool.name()),
    [...CORE_TOOL_NAMES],
  );
});

test("image generation follows its own settings block", () => {
  const settings = defaultSettings();
  settings.imageGeneration = { enabled: true };
  assertEquals(
    builtinPlugins(settings).find(
      (entry) => entry.id === "builtin:image-generation",
    )?.enabled,
    true,
  );
  settings.imageGeneration = { enabled: false };
  assertEquals(
    builtinPlugins(settings).find(
      (entry) => entry.id === "builtin:image-generation",
    )?.enabled,
    false,
  );
});

test("a resident capability snapshot wins over the settings fallback", () => {
  const settings = defaultSettings();
  settings.enableArtifact = true;
  // No resident session: the settings reader decides.
  assertEquals(
    builtinPlugins(settings).find((entry) => entry.id === "builtin:artifact")
      ?.enabled,
    true,
  );
  // A resident session's snapshot is the capability the Runtime actually runs.
  assertEquals(
    builtinPlugins(settings, { capabilities: { artifact: false } }).find(
      (entry) => entry.id === "builtin:artifact",
    )?.enabled,
    false,
  );
  settings.enableArtifact = false;
  assertEquals(
    builtinPlugins(settings, { capabilities: { artifact: true } }).find(
      (entry) => entry.id === "builtin:artifact",
    )?.enabled,
    true,
  );
});

test("every row carries a reason and a valid api version", () => {
  for (const row of builtinPlugins(defaultSettings())) {
    assert(row.reason.trim() !== "", `${row.id} must explain its state`);
    assert(row.contributes.length > 0, `${row.id} must name a seam`);
    assertEquals(BUILTIN_PLUGIN_API_VERSION, 1);
  }
});

test("web tools follow the webSearch enabled setting", () => {
  const settings = defaultSettings();
  settings.webSearch = { enabled: true };
  const rows = builtinPlugins(settings);
  assertEquals(
    rows.find((entry) => entry.id === WEB_TOOLS_PLUGIN_ID)?.enabled,
    true,
  );
  settings.webSearch = { enabled: false };
  assertEquals(
    builtinPlugins(settings).find((entry) => entry.id === WEB_TOOLS_PLUGIN_ID)
      ?.enabled,
    false,
  );
  assertEquals(
    createWebToolsContribution(defaultSettings()).id,
    WEB_TOOLS_PLUGIN_ID,
  );
});

test("compaction is one default-enabled built-in plugin", () => {
  const rows = builtinPlugins(defaultSettings());
  const compaction = rows.find((row) => row.id === COMPACTION_PLUGIN_ID);
  assert(compaction !== undefined, "compaction must be one built-in plugin");
  assertEquals(compaction?.contributes, ["compaction"]);
  assertEquals(compaction?.enabled, true);
  assertEquals(compaction?.reason, COMPACTION_PLUGIN.reason);

  const disabled = defaultSettings();
  disabled.compaction = { ...disabled.compaction!, enabled: false };
  assertEquals(
    builtinPlugins(disabled).find((row) => row.id === COMPACTION_PLUGIN_ID)
      ?.enabled,
    false,
  );

  const resolved = BUILTIN_COMPACTION_CONTRIBUTION.resolve(defaultSettings());
  assertEquals(resolved.enabled, true);
  assertEquals(resolved.threshold, 0.65);
  assertEquals(resolved.targetRatio, 0.35);
  assertEquals(resolved.template, "auto");
  assertEquals(
    BUILTIN_COMPACTION_CONTRIBUTION.resolve(undefined).enabled,
    true,
  );
  assertEquals(
    BUILTIN_COMPACTION_CONTRIBUTION.resolve(disabled).enabled,
    false,
  );
});
