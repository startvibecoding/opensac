// Integration test: a dsh Cordis package's webServer route is reachable on
// the Core HTTP listener when started through the Core command.

import { assert, assertEquals } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { startCoreCommand } from "./core.ts";
import { trustPlugin, untrustPlugin } from "../agentruntime/plugin/trust.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

function writeRoutePlugin(): void {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const dir = join(configDir, "plugins", "route-fixture");
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/dsh-route-fixture",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
        peerDependencies: { "@deepseek-ai/cordis": "^4.2.0" },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "cordis.patch.yml"),
    "- insert:\n    - id: route-fixture\n      name: '@acme/dsh-route-fixture'\n",
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    [
      "export const name = 'route-fixture';",
      "export const inject = ['webServer'];",
      "export function apply(ctx) {",
      "  ctx.effect(() => ctx.webServer.register({",
      "    kind: 'exact',",
      "    path: '/dsh-route-fixture/ping',",
      "    handler(req, res) {",
      "      res.writeHead(200, { 'content-type': 'application/json' });",
      "      res.end(JSON.stringify({ ok: true, path: req.url }));",
      "    },",
      "  }));",
      "}",
      "",
    ].join("\n"),
  );
  trustPlugin("route-fixture", "global");
}

test("the Core command serves a trusted dsh package's webServer route", async () => {
  writeRoutePlugin();
  const handle = await startCoreCommand({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
  });
  try {
    const response = await fetch(
      new URL("/dsh-route-fixture/ping?x=1", handle.url),
    );
    assertEquals(response.status, 200);
    const body = (await response.json()) as { ok: boolean; path: string };
    assertEquals(body.ok, true);
    assertEquals(body.path, "/dsh-route-fixture/ping?x=1");

    // Unmatched paths still reach the Core/static fallback path (404 here).
    const missing = await fetch(new URL("/not-a-plugin-route", handle.url));
    assertEquals(missing.status, 404);
    assert(
      (await missing.text()).includes("Not found"),
      "Core 404 should remain intact",
    );
  } finally {
    await handle.stop();
    untrustPlugin("route-fixture");
  }
});
