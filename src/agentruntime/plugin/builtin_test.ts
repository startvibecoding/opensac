// Tests for the built-in plugin layer (proposal §6.4 item 1).
//
// The load-bearing claim is that this table is a *projection*, not a second
// source of truth: every `enabled` here must agree with the reader the Runtime
// itself consults. A hardcoded `true` would keep a disabled capability listed as
// running, which is exactly the drift this file exists to prevent.

import { assert, assertEquals } from "../../compat/assert.ts";
import { defaultSettings } from "../../config/settings.ts";
import { BROWSER_TOOL_CONTRIBUTION } from "../../browser/mod.ts";
import { BUILTIN_PLUGIN_API_VERSION, builtinPlugins } from "./builtin.ts";
import { test } from "#testing";

/** The ids every build advertises, in install order. */
const ALWAYS_INSTALLED = ["builtin:core-tools", "builtin:skills"];

test("the always-installed capabilities are listed and enabled", () => {
  const rows = builtinPlugins(defaultSettings());
  for (const id of ALWAYS_INSTALLED) {
    const row = rows.find((entry) => entry.id === id);
    assert(row !== undefined, `missing built-in: ${id}`);
    assertEquals(row.enabled, true, `${id} is unconditional`);
    assertEquals([...row.contributes], ["tools"]);
  }
});

test("the browser row names the contribution id the Runtime installs", () => {
  const rows = builtinPlugins(defaultSettings());
  const browser = rows.find(
    (entry) => entry.id === BROWSER_TOOL_CONTRIBUTION.id,
  );
  // The list and the registry cannot drift: the id is the same constant the
  // contribution door registers under.
  assert(browser !== undefined, "the browser capability must be listed");
  assertEquals(BROWSER_TOOL_CONTRIBUTION.id, "builtin:browser");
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

test("every row carries a reason and a valid api version", () => {
  for (const row of builtinPlugins(defaultSettings())) {
    assert(row.reason.trim() !== "", `${row.id} must explain its state`);
    assert(row.contributes.length > 0, `${row.id} must name a seam`);
    assertEquals(BUILTIN_PLUGIN_API_VERSION, 1);
  }
});
