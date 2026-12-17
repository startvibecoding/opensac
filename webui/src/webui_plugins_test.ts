// Tests for compiled-in WebUI plugins.
//
// The plugins import vendored icon/primitive modules, so they are proven the
// same way the other WebUI modules are: bundle a smoke entry with the real
// WebUI build options and run it under Node.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../../src/compat/assert.ts";
import { fromFileUrl, join } from "../../src/compat/path.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { build } from "esbuild";
import { test } from "#testing";
import { webuiBuildOptions } from "../../scripts/webui_build.ts";
import { BUILTIN_WEBUI_PLUGINS } from "./plugins/index.ts";

const repoRoot = fromFileUrl(new URL("../../", import.meta.url));
const smokeEntry = join(repoRoot, "webui", "src", "webui_plugins_smoke.ts");
const outDir = join(repoRoot, "dist", "webui-builtin-plugins-smoke");

interface SmokeResult {
  statuses: Array<{
    id: string;
    source?: string;
    state: string;
    reason: string;
  }>;
  panelIds: string[];
  mainKeys: string[];
  sectionIds: string[];
  sectionIconIds: string[];
  pluginIds: string[];
  coreCallMethods: string[];
  selected: string;
  hostBefore: { activeSessionId: string; workDir: string };
  hostAfter: { activeSessionId: string; workDir: string };
  mainMarkupLengths: number[];
  sectionMarkupLengths: number[];
  iconMarkupLengths: number[];
  beforeDispose: number;
  afterDispose: number;
  activeBeforeDisable: string;
  activeAfterDisable: string;
  statusesStable: boolean;
  statusesStableAfterToggle: boolean;
  disabledStats: {
    panels: string[];
    mains: string[];
    status?: string;
    reason?: string;
  };
  enabledStats: {
    panels: string[];
    mains: string[];
    status?: string;
  };
}

let cache: SmokeResult | null = null;

async function runSmoke(): Promise<SmokeResult> {
  if (cache !== null) return cache;
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const options = webuiBuildOptions([smokeEntry], outDir, {
    write: true,
    externalReact: true,
  });
  await build({
    ...options,
    alias: {
      ...(options.alias ?? {}),
      "decode-named-character-reference": join(
        repoRoot,
        "node_modules",
        "decode-named-character-reference",
        "index.js",
      ),
    },
  });
  const stdout = execFileSync(
    process.execPath,
    [join(outDir, "webui_plugins_smoke.js")],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  cache = JSON.parse(stdout) as SmokeResult;
  return cache;
}

test("built-in WebUI plugins mount as active built-in fibers", async () => {
  const result = await runSmoke();
  assertEquals(result.statuses.length, BUILTIN_WEBUI_PLUGINS.length);
  assertEquals(
    result.statuses.map((status) => status.id),
    [
      "builtin:webui-stats",
      "builtin:webui-cron",
      "builtin:webui-experts",
      "builtin:webui-skills",
      "builtin:webui-knowledge",
      "builtin:webui-skillhub",
      "builtin:webui-providers",
      "builtin:webui-mcp",
      "builtin:webui-env",
      "builtin:webui-memory",
    ],
  );
  for (const status of result.statuses) {
    assertEquals(status.source, "builtin");
    assertEquals(status.state, "active", status.reason);
  }
  assertEquals(result.pluginIds, [
    "builtin:webui-stats",
    "builtin:webui-cron",
    "builtin:webui-experts",
    "builtin:webui-skills",
    "builtin:webui-knowledge",
    "builtin:webui-skillhub",
  ]);
});

test("built-in WebUI plugins register the shell-owned slots", async () => {
  const result = await runSmoke();
  assertEquals(result.panelIds, [
    "stats",
    "cron",
    "experts",
    "skills",
    "knowledge",
    "skillhub",
  ]);
  assertEquals(result.mainKeys, [
    "stats",
    "cron",
    "experts",
    "skills",
    "knowledge",
    "skillhub",
  ]);
  assertEquals(result.sectionIds, [
    "providers",
    "mcp",
    "env",
    "memory",
    "skillhub",
  ]);
  assertEquals(result.sectionIconIds, [
    "providers",
    "mcp",
    "env",
    "memory",
    "skillhub",
  ]);
});

test("built-in WebUI plugins project the Core service and host state", async () => {
  const result = await runSmoke();
  assertEquals(result.coreCallMethods, ["manage.env.get"]);
  assertEquals(result.selected, "forked-session");
  assertEquals(result.hostBefore.workDir, "/workspace");
  assertEquals(result.hostBefore.activeSessionId, "session-1");
  assertEquals(result.hostAfter.activeSessionId, "session-2");
  assertEquals(result.hostAfter.workDir, "/workspace");
});

test("built-in WebUI plugin panels and settings render their initial views", async () => {
  const result = await runSmoke();
  assertEquals(result.mainMarkupLengths.length, 6);
  assertEquals(result.sectionMarkupLengths.length, 5);
  assertEquals(result.iconMarkupLengths.length, 6);
  for (const length of [
    ...result.mainMarkupLengths,
    ...result.sectionMarkupLengths,
    ...result.iconMarkupLengths,
  ]) {
    assert(length > 0, "plugin slot must render non-empty markup");
  }
});

test("disposing the WebUI plugin runtime removes every built-in slot entry", async () => {
  const result = await runSmoke();
  assertEquals(result.beforeDispose, 22);
  assertEquals(result.afterDispose, 0);
});

test("disabling a built-in WebUI plugin removes its slots and enabling restores them", async () => {
  const result = await runSmoke();
  assertEquals(result.statusesStable, true);
  assertEquals(result.statusesStableAfterToggle, true);
  assertEquals(result.activeBeforeDisable, "stats");
  assertEquals(result.activeAfterDisable, "");
  assert(!result.disabledStats.panels.includes("stats"));
  assert(!result.disabledStats.mains.includes("stats"));
  assertEquals(result.disabledStats.status, "skipped");
  assertStringIncludes(result.disabledStats.reason ?? "", "disabled");
  assertEquals(result.enabledStats.panels, [
    "stats",
    "cron",
    "experts",
    "skills",
    "knowledge",
    "skillhub",
  ]);
  assertEquals(result.enabledStats.mains, [
    "stats",
    "cron",
    "experts",
    "skills",
    "knowledge",
    "skillhub",
  ]);
  assertEquals(result.enabledStats.status, "active");
});
