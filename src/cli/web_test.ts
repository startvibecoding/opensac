// Tests for the `opensac web` entry.
//
// The important one is end-to-end: a real Core HTTP server with the static
// handler mounted, fetched over the loopback interface. That proves the WebUI
// and the Core protocol share one origin, so a browser needs no CORS allowance.
// Credentials are a separate concern: an upgrade cannot carry the Authorization
// header, which is what the one-time ticket in `src/core/ticket.ts` is for.

import { assertEquals, assert } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { CoreServer, type CoreServerHandle } from "../core/server.ts";
import { createStaticAssetHandler } from "../core/static_assets.ts";
import {
  buildWebBundle,
  executeWebCommand,
  type WebCommandOptions,
  injectWebWorkDir,
  resolveWebDistDir,
  webBundleExists,
  webDistCandidates,
  webStaticAssets,
} from "./web.ts";
import { test } from "#testing";

function bundleDir(): string {
  const root = nodeRuntime.makeTempDirSync({ prefix: "osa-web-dist-" });
  nodeRuntime.mkdirSync(join(root, "assets"), { recursive: true });
  nodeRuntime.writeTextFileSync(join(root, "index.html"), "<html>web</html>");
  nodeRuntime.writeTextFileSync(join(root, "assets", "app.js"), "export {};");
  return root;
}

async function startWebLikeServer(dist: string): Promise<CoreServerHandle> {
  const server = new CoreServer({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
    version: "0.1.0-test",
    protocolVersion: 7,
    staticAssets: createStaticAssetHandler(dist),
  });
  return await server.start();
}

test("the web bundle directory resolves from the repo and the environment", () => {
  assertEquals(resolveWebDistDir("/explicit").endsWith("explicit"), true);
  const previous = nodeRuntime.env.get("OSA_WEBUI_DIST");
  try {
    nodeRuntime.env.set("OSA_WEBUI_DIST", "/from-env");
    assertEquals(resolveWebDistDir(), "/from-env");
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OSA_WEBUI_DIST");
    else nodeRuntime.env.set("OSA_WEBUI_DIST", previous);
  }
  assertEquals(resolveWebDistDir().endsWith(join("webui", "dist")), true);
});

test("the bundle resolves in a checkout and in an installed package", () => {
  // The published package inlines every module into `<package>/bin/opensac.js`,
  // so `import.meta.url` no longer points at `src/cli/web.ts`. Both layouts are
  // candidates, and only the one holding a built entry document is used.
  const checkout = webDistCandidates(new URL("file:///repo/src/cli/web.ts"));
  assertEquals(checkout.length, 2);
  for (const candidate of checkout) {
    assertEquals(candidate.endsWith(join("webui", "dist")), true);
  }
  assertEquals(checkout[0], join("/repo", "webui", "dist"));
  assertEquals(checkout[1], join("/repo", "src", "webui", "dist"));

  const packaged = webDistCandidates(
    new URL("file:///usr/lib/node_modules/opensac-installer/bin/opensac.js"),
  );
  assertEquals(
    packaged[1],
    join("/usr/lib/node_modules/opensac-installer", "webui", "dist"),
  );
  // A checkout's second candidate is never the package root, so a source tree
  // cannot accidentally resolve a sibling installation's bundle.
  assertEquals(packaged[0], join("/usr/lib/node_modules", "webui", "dist"));
});

test("the web entry stamps the launch directory into the page", async () => {
  // The placeholder the WebUI reads (`webui/src/index.tsx`) must carry the
  // server's cwd, not the `/` default: otherwise every session created from the
  // browser is rooted at the filesystem root.
  const replaced = injectWebWorkDir(
    '<meta name="opensac-workdir" content="/" />',
    '/work/a&b"c',
  );
  assertEquals(
    replaced,
    '<meta name="opensac-workdir" content="/work/a&amp;b&quot;c" />',
  );
  const inserted = injectWebWorkDir("<html><head></head></html>", "/work");
  assertEquals(
    inserted,
    '<html><head><meta name="opensac-workdir" content="/work" />\n</head></html>',
  );

  const dist = bundleDir();
  try {
    const handler = webStaticAssets(dist, "/work/project");
    const index = await handler.resolve("/");
    assert((await index?.text())?.includes('content="/work/project"') ?? false);
    // SPA reloads get the same injected document.
    const route = await handler.resolve("/session/abc");
    assert((await route?.text())?.includes('content="/work/project"') ?? false);
  } finally {
    nodeRuntime.removeSync(dist, { recursive: true });
  }
});

test("a missing bundle is reported instead of serving an empty page", async () => {
  const empty = nodeRuntime.makeTempDirSync({ prefix: "osa-web-empty-" });
  try {
    const lines: string[] = [];
    const result = await executeWebCommand({
      distDir: empty,
      noBuild: true,
      write: (line: string) => lines.push(line),
    });
    assertEquals(result.exitCode, 1);
    assert(
      (result.error ?? "").includes("WebUI bundle not found"),
      `unexpected error: ${result.error}`,
    );
    assertEquals(lines, []);
  } finally {
    nodeRuntime.removeSync(empty, { recursive: true });
  }
});

test("the WebUI and the Core protocol share one origin", async () => {
  const dist = bundleDir();
  const handle = await startWebLikeServer(dist);
  try {
    // The entry document and its assets come from the same origin as the API.
    const index = await fetch(new URL("/", handle.url));
    assertEquals(index.status, 200);
    assertEquals(index.headers.get("content-type"), "text/html; charset=utf-8");
    assertEquals(await index.text(), "<html>web</html>");
    const asset = await fetch(new URL("/assets/app.js", handle.url));
    assertEquals(asset.status, 200);
    // The Core protocol is untouched on the same listener.
    const health = await fetch(new URL("/health", handle.url));
    assertEquals(health.status, 200);
    assertEquals(await health.json(), { healthy: true });
    // A client-side route still resolves to the entry document.
    const route = await fetch(new URL("/session/abc", handle.url));
    assertEquals(route.status, 200);
    assertEquals(await route.text(), "<html>web</html>");
    // An unknown API path is still the Core's 404, not the SPA index.
    const missing = await fetch(new URL("/nope.js", handle.url));
    assertEquals(missing.status, 404);
  } finally {
    await handle.stop();
    nodeRuntime.removeSync(dist, { recursive: true });
  }
});

test({
  name: "an abort after startup stops the running web entry",
  time: 5_000,
  async fn() {
    const dist = bundleDir();
    try {
      const controller = new AbortController();
      let aborted = false;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const startCore = (async (options: {
        signal?: AbortSignal;
      }): Promise<unknown> => {
        const done = new Promise<number>((resolve) => {
          const stop = (): void => {
            aborted = true;
            resolve(0);
          };
          if (options.signal?.aborted === true) stop();
          else options.signal?.addEventListener("abort", stop, { once: true });
        });
        signalStarted();
        return { url: "http://127.0.0.1:1", done, stop: async () => {} };
      }) as unknown as WebCommandOptions["startCore"];
      const lines: string[] = [];
      const running = executeWebCommand({
        distDir: dist,
        noBuild: true,
        signal: controller.signal,
        startCore,
        write: (line) => lines.push(line),
      });
      await started;
      controller.abort();
      assertEquals((await running).exitCode, 0);
      assertEquals(aborted, true);
      assert(lines.some((line) => line.includes("web:")));
    } finally {
      nodeRuntime.removeSync(dist, { recursive: true });
    }
  },
});

test("the storyboard bundle builds and is detected", () => {
  const dist = resolveWebDistDir();
  const built = webBundleExists(dist) || buildWebBundle(() => {});
  assertEquals(built, true, "the storyboard bundle must be buildable");
  assertEquals(webBundleExists(dist), true);
});
