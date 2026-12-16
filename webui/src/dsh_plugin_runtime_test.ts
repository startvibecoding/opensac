// Tests for the browser-side dsh WebUI client-plugin runtime.
//
// The runtime imports vendored primitives (CSS Modules), so it is proven by
// bundling a smoke entry with the WebUI build options and running it under Node,
// mirroring the markdown renderer test.

import { assert, assertEquals } from "../../src/compat/assert.ts";
import { fromFileUrl, join } from "../../src/compat/path.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { build } from "esbuild";
import { test } from "#testing";
import { webuiBuildOptions } from "../../scripts/webui_build.ts";

const repoRoot = fromFileUrl(new URL("../../", import.meta.url));
const smokeEntry = join(repoRoot, "webui", "src", "dsh_plugin_smoke.ts");
const outDir = join(repoRoot, "dist", "webui-dsh-plugin-smoke");

interface SmokeResult {
  statuses: Array<{
    id: string;
    state: string;
    reason: string;
    missing: string[];
  }>;
  slots: number;
  slotKey: string;
  t: string;
  answer: number | null;
  hasReact: boolean;
  afterDispose: number;
  optionId: string;
  pluginIds: string[];
  scopedPluginId: string;
  commandOptions: string[];
  slotEvent: boolean;
  localeActive: boolean;
  themeThemes: boolean;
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
    [join(outDir, "dsh_plugin_smoke.js")],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  cache = JSON.parse(stdout) as SmokeResult;
  return cache;
}

test("a lazy-CJS dsh client bundle mounts as a Cordis fiber and registers slots", async () => {
  const result = await runSmoke();
  const card = result.statuses.find((status) => status.id === "acme.dsh-card");
  assertEquals(card?.state, "active");
  assertEquals(result.slots, 2);
  assertEquals(result.slotKey, "acme-settings");
  assertEquals(result.optionId, "acme-settings");
  assertEquals(result.pluginIds, ["acme.dsh-card", "acme.dsh-card"]);
  assertEquals(result.scopedPluginId, "acme.dsh-card");
  assertEquals(result.commandOptions, ["acme-command"]);
  assertEquals(result.slotEvent, true);
  assertEquals(result.localeActive, true);
  assertEquals(result.themeThemes, true);
  assert(
    result.t === "Hello" || result.t === "你好",
    `unexpected translation: ${result.t}`,
  );
  assertEquals(result.answer, 42);
  assertEquals(result.hasReact, true);
  assertEquals(result.afterDispose, 0);
});

test("a bundle requiring an unsupported module fails with a readable reason", async () => {
  const result = await runSmoke();
  const missing = result.statuses.find(
    (status) => status.id === "acme.dsh-missing",
  );
  assertEquals(missing?.state, "failed");
  assert(
    missing?.reason.includes("is not available in the OpenSAC WebUI"),
    `unexpected reason: ${missing?.reason}`,
  );
});
