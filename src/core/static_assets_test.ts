// Tests for the static asset handler the `opensac web` entry mounts on the Core
// HTTP transport.
//
// The properties that matter are path safety (nothing outside the bundle root is
// reachable), the SPA fallback (client-side routes survive a reload), and the
// distinction between a missing *asset* (404, not an HTML page) and a missing
// *route* (the SPA index).

import { assertEquals } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { createStaticAssetHandler } from "./static_assets.ts";
import { test } from "#testing";

function bundle(): string {
  const root = nodeRuntime.makeTempDirSync({ prefix: "osa-static-" });
  nodeRuntime.mkdirSync(join(root, "assets"), { recursive: true });
  nodeRuntime.writeTextFileSync(join(root, "index.html"), "<html>app</html>");
  nodeRuntime.writeTextFileSync(join(root, "assets", "app.js"), "export {};");
  nodeRuntime.writeTextFileSync(join(root, "styles.css"), "body{}");
  // A file outside the bundle root, to prove traversal cannot reach it.
  nodeRuntime.writeTextFileSync(
    join(root, "..", "osa-static-secret.txt"),
    "no",
  );
  return root;
}

test("the root path serves the SPA index", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    const response = await handler.resolve("/");
    assertEquals(response?.status, 200);
    assertEquals(
      response?.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    assertEquals(response?.headers.get("cache-control"), "no-store");
    assertEquals(await response?.text(), "<html>app</html>");
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("assets are served with their content type", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    const js = await handler.resolve("/assets/app.js");
    assertEquals(js?.status, 200);
    assertEquals(
      js?.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    // Fingerprinted bundle output is immutable; hand-written names are not.
    assertEquals(
      js?.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    const css = await handler.resolve("/styles.css");
    assertEquals(css?.headers.get("content-type"), "text/css; charset=utf-8");
    assertEquals(css?.headers.get("cache-control"), "no-cache");
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("a client-side route falls back to the index", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    const response = await handler.resolve("/session/abc123");
    assertEquals(response?.status, 200);
    assertEquals(
      response?.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    assertEquals(await response?.text(), "<html>app</html>");
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("the entry document transform reaches the root and SPA fallback", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root, {
      transformIndex: (html) => html.replace("app", "transformed"),
    });
    assertEquals(
      await (await handler.resolve("/"))?.text(),
      "<html>transformed</html>",
    );
    assertEquals(
      await (await handler.resolve("/session/abc"))?.text(),
      "<html>transformed</html>",
    );
    // The transform is for the entry document only: an asset stays byte-exact.
    assertEquals(
      await (await handler.resolve("/assets/app.js"))?.text(),
      "export {};",
    );
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("a missing asset is not answered with the index", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    // The handler declines so the Core transport answers its own 404.
    assertEquals(await handler.resolve("/assets/missing.js"), undefined);
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("traversal outside the bundle root is refused", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    for (const path of [
      "/../osa-static-secret.txt",
      "/../../etc/passwd",
      "/assets/../../osa-static-secret.txt",
      "..\\osa-static-secret.txt",
      "/%2e%2e/osa-static-secret.txt",
      "/\0etc/passwd",
    ]) {
      const response = await handler.resolve(path);
      const body = response === undefined ? "" : await response.text();
      assertEquals(
        body.includes("no") || body.includes("root:"),
        false,
        `${path} must not escape the bundle root`,
      );
    }
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("an empty bundle directory declines everything", async () => {
  const root = nodeRuntime.makeTempDirSync({ prefix: "osa-static-empty-" });
  try {
    const handler = createStaticAssetHandler(root);
    assertEquals(await handler.resolve("/"), undefined);
    assertEquals(await handler.resolve("/index.js"), undefined);
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
  }
});

test("fetch and XHR requests do not receive the SPA index", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    const pluginFetch = new Request("http://localhost/dsh-market/status", {
      headers: {
        accept: "application/json",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
      },
    });
    assertEquals(
      await handler.resolve("/dsh-market/status", pluginFetch),
      undefined,
    );

    const biliProbe = new Request("http://localhost/__bili/?embed=1", {
      headers: { accept: "*/*", "sec-fetch-dest": "empty" },
    });
    assertEquals(await handler.resolve("/__bili/", biliProbe), undefined);

    const postRoute = new Request("http://localhost/dsh-market/install", {
      method: "POST",
      headers: { accept: "*/*" },
    });
    assertEquals(
      await handler.resolve("/dsh-market/install", postRoute),
      undefined,
    );
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});

test("browser document navigations still fall back to the SPA index", async () => {
  const root = bundle();
  try {
    const handler = createStaticAssetHandler(root);
    const navigation = new Request("http://localhost/session/abc123", {
      headers: {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
      },
    });
    const response = await handler.resolve("/session/abc123", navigation);
    assertEquals(response?.status, 200);
    assertEquals(
      response?.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    assertEquals(await response?.text(), "<html>app</html>");
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
    nodeRuntime.removeSync(join(root, "..", "osa-static-secret.txt"));
  }
});
