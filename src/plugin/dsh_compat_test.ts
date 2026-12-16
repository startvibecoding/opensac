// Tests for the minimal dsh host-service compatibility layer.

import { assert, assertEquals } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { readPackage } from "../agentruntime/plugin/discovery.ts";
import { PluginLoader } from "../agentruntime/plugin/plugin_loader.ts";
import { test } from "#testing";

function writeDshRouteFixture(): string {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-dsh-compat-" });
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
      "import z from '@deepseek-ai/schemastery';",
      "export const name = 'route-fixture';",
      "export const Config = z.object({ flag: z.boolean().default(true) }).loose();",
      "export const inject = ['webServer', 'loader'];",
      "export function apply(ctx) {",
      "  ctx.effect(() => ctx.webServer.register({",
      "    kind: 'exact',",
      "    path: '/dsh-compat/echo',",
      "    handler(req, res) {",
      "      const chunks = [];",
      "      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));",
      "      req.on('end', () => {",
      "        res.writeHead(200, { 'content-type': 'application/json' });",
      "        res.end(JSON.stringify({",
      "          method: req.method,",
      "          url: req.url,",
      "          body: Buffer.concat(chunks).toString('utf8'),",
      "          entries: ctx.loader.entries().map((entry) => entry.options.name),",
      "        }));",
      "      });",
      "    },",
      "  }));",
      "}",
      "",
    ].join("\n"),
  );
  return dir;
}

test("a dsh Cordis package sees schemastery, webServer, and loader compatibility", async () => {
  const dir = writeDshRouteFixture();
  const discovered = readPackage(dir, "global");
  assert(discovered !== undefined, "fixture must be discovered");
  const loader = new PluginLoader({ isTrusted: () => true });
  const server = nodeRuntime.serve(async (request) => {
    const web = loader.service<{
      handleRequest(request: Request): Promise<boolean>;
    }>("webServer");
    if (web !== undefined && (await web.handleRequest(request))) {
      return undefined;
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const loaded = await loader.load({
      id: discovered.id,
      dir: discovered.dir,
      entry: discovered.entry,
      manifest: discovered.manifest,
      source: discovered.source,
      cordisComponents: discovered.cordisComponents,
      dshClient: discovered.dshClient,
    });
    assertEquals(loaded.state, "active", loaded.reason);
    assertEquals(loader.service("version"), "0.3.0-rc.2");
    assert(loader.service("connection") !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const base = `http://127.0.0.1:${server.addr.port}`;
    const response = await fetch(`${base}/dsh-compat/echo?x=1`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    assertEquals(response.status, 200);
    const body = (await response.json()) as {
      method: string;
      url: string;
      body: string;
      entries: string[];
    };
    assertEquals(body.method, "POST");
    assertEquals(body.url, "/dsh-compat/echo?x=1");
    assertEquals(body.body, "hello");
    assert(body.entries.includes("@acme/dsh-route-fixture"));
  } finally {
    await server.shutdown();
    await loader.shutdown();
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("an unmatched webServer path falls through to the Core handler", async () => {
  const dir = writeDshRouteFixture();
  const discovered = readPackage(dir, "global");
  assert(discovered !== undefined);
  const loader = new PluginLoader({ isTrusted: () => true });
  const server = nodeRuntime.serve(async (request) => {
    const web = loader.service<{
      handleRequest(request: Request): Promise<boolean>;
    }>("webServer");
    if (web !== undefined && (await web.handleRequest(request))) {
      return undefined;
    }
    return new Response("fallback", { status: 200 });
  });
  try {
    await loader.load({
      id: discovered.id,
      dir: discovered.dir,
      entry: discovered.entry,
      manifest: discovered.manifest,
      source: discovered.source,
      cordisComponents: discovered.cordisComponents,
      dshClient: discovered.dshClient,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const base = `http://127.0.0.1:${server.addr.port}`;
    const response = await fetch(`${base}/not-a-plugin-route`);
    assertEquals(response.status, 200);
    assertEquals(await response.text(), "fallback");
  } finally {
    await server.shutdown();
    await loader.shutdown();
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
