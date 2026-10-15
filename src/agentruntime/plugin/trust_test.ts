// Tests for the plugin trust record.
//
// The trust file lives under the process-wide config directory, so every test
// here runs inside an isolated `OPENSAC_DIR` (see AGENTS.md "Tests must isolate
// user state"). Keep this file sequential: the env var is process-wide.

import { assertEquals, assert } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { configDir } from "../../config/settings.ts";
import {
  isPluginTrusted,
  pluginInstallDir,
  pluginTrustPath,
  readPluginTrust,
  trustPlugin,
  untrustPlugin,
} from "./trust.ts";
import { testWithIsolatedConfig as test } from "../../test_helpers.ts";

const PLUGIN_ID = "acme.search";

test("an absent trust record denies everything", () => {
  const record = readPluginTrust();
  assertEquals(record.version, 1);
  assertEquals(record.plugins, {});
  assertEquals(isPluginTrusted(PLUGIN_ID), false);
});

test("trust grants and revokes one plugin id", () => {
  trustPlugin(PLUGIN_ID, "global", "@acme/opensac-search@1.0.0");
  assertEquals(isPluginTrusted(PLUGIN_ID), true);
  const record = readPluginTrust();
  assertEquals(record.plugins[PLUGIN_ID].source, "global");
  assertEquals(record.plugins[PLUGIN_ID].spec, "@acme/opensac-search@1.0.0");
  assert(record.plugins[PLUGIN_ID].grantedAt !== "");
  untrustPlugin(PLUGIN_ID);
  assertEquals(isPluginTrusted(PLUGIN_ID), false);
  // Idempotent.
  untrustPlugin(PLUGIN_ID);
  assertEquals(isPluginTrusted(PLUGIN_ID), false);
});

test("the trust record lives beside the user configuration", () => {
  assertEquals(pluginTrustPath(), join(configDir(), "plugins", "allow.json"));
  assertEquals(pluginInstallDir(), join(configDir(), "plugins"));
  trustPlugin(PLUGIN_ID, "project");
  const text = nodeRuntime.readTextFileSync(pluginTrustPath());
  assert(text.includes(PLUGIN_ID), "trust file must be written");
});

test("a corrupt trust record denies everything", () => {
  trustPlugin(PLUGIN_ID, "project");
  nodeRuntime.writeTextFileSync(pluginTrustPath(), "{ not json");
  assertEquals(isPluginTrusted(PLUGIN_ID), false);
  assertEquals(readPluginTrust().plugins, {});
});
