// Tests for the platform-independent package build's resource copies.
//
// The load-bearing one is that the WebUI bundle ships with the package: an
// installed `opensac web` serves `<package>/webui/dist`, and without the copy
// the entry could only report a missing bundle.

import { runtime } from "../src/platform/runtime.ts";
import { assertEquals, assert } from "../src/compat/assert.ts";
import { join } from "../src/compat/path.ts";
import { assetCopies, copyAssets, nodePackageJson } from "./build_node.ts";
import { test } from "#testing";

function repoDir(): string {
  return join(new URL("..", import.meta.url).pathname);
}

/** Whether the WebUI bundle has been built in this checkout. */
function hasWebuiBundle(): boolean {
  try {
    return runtime.statSync(join(repoDir(), "webui", "dist", "index.html"))
      .isFile;
  } catch {
    return false;
  }
}

test("the package manifest lists the directories it ships", () => {
  const files = nodePackageJson("1.2.3").files;
  assert(files.includes("webui/"), `webui/ is missing: ${files.join(", ")}`);
  for (const required of [
    "bin/",
    "stats/",
    "context/",
    "platform/",
    // The public SDK a plugin compiles against (proposal §11 risk 5).
    "sdk/",
  ]) {
    assert(files.includes(required), `${required} is missing`);
  }
  // The bundle is the only entry point; a package that also shipped `src/`
  // would be a second, divergent copy of the runtime.
  assertEquals(files.includes("src/"), false);
});

test("the published package exposes the public SDK as a subpath", () => {
  const manifest = nodePackageJson("1.2.3") as unknown as {
    exports: Record<string, string>;
  };
  assertEquals(manifest.exports["."], "./bin/opensac.js");
  // ESM has no directory-index resolution, so each module root must point at
  // its `mod.ts` explicitly; the wildcard keeps deep files reachable.
  assertEquals(manifest.exports["./sdk/plugin"], "./sdk/plugin/mod.ts");
  assertEquals(manifest.exports["./sdk/agent"], "./sdk/agent/mod.ts");
  assertEquals(manifest.exports["./sdk/events"], "./sdk/events/mod.ts");
  assertEquals(manifest.exports["./sdk/*"], "./sdk/*");
});

test("the public SDK is copied beside the bundle", () => {
  const copies = assetCopies(repoDir(), "/package");
  const sdk = copies.find((copy) => copy.from.endsWith(join("sdk")));
  assert(sdk !== undefined, "the public SDK is not an asset");
  assertEquals(sdk?.to, join("/package", "sdk"));
  // The repository really holds the contract the build would copy: a plugin
  // author must be able to compile against the published files, so the copy
  // carries the source of truth rather than a generated duplicate.
  assertEquals(
    runtime.statSync(join(sdk!.from, "plugin", "types.ts")).isFile,
    true,
  );
});

test.skipIf(
  !hasWebuiBundle(),
  "the WebUI bundle is copied beside the bundle",
  () => {
    const copies = assetCopies(repoDir(), "/package");
    const webui = copies.find((copy) =>
      copy.from.endsWith(join("webui", "dist")),
    );
    assert(webui !== undefined, "the WebUI bundle is not an asset");
    assertEquals(webui?.to, join("/package", "webui", "dist"));
    // The repository really holds the bundle the build would copy.
    assertEquals(
      runtime.statSync(join(webui!.from, "index.html")).isFile,
      true,
    );
  },
);

test("a src/ asset is copied to the package root, not under src/", () => {
  const copies = assetCopies(repoDir(), "/package");
  const dashboard = copies.find((copy) =>
    copy.from.endsWith(join("stats", "dashboard.html")),
  );
  assertEquals(dashboard?.to, join("/package", "stats", "dashboard.html"));
});

test("copyAssets reproduces the published layout", async () => {
  const root = await runtime.makeTempDir({ prefix: "opensac-node-pack-" });
  try {
    const repo = join(root, "repo");
    const out = join(root, "node");
    await runtime.mkdir(join(repo, "webui", "dist", "assets"), {
      recursive: true,
    });
    await runtime.mkdir(join(repo, "src", "stats"), { recursive: true });
    await runtime.writeTextFile(
      join(repo, "webui", "dist", "index.html"),
      "<html>web</html>",
    );
    await runtime.writeTextFile(
      join(repo, "webui", "dist", "assets", "app.js"),
      "export {};",
    );
    await runtime.writeTextFile(
      join(repo, "src", "stats", "dashboard.html"),
      "<html>stats</html>",
    );

    await copyAssets(repo, out);

    assertEquals(
      await runtime.readTextFile(join(out, "webui", "dist", "index.html")),
      "<html>web</html>",
    );
    assertEquals(
      await runtime.readTextFile(
        join(out, "webui", "dist", "assets", "app.js"),
      ),
      "export {};",
    );
    assertEquals(
      await runtime.readTextFile(join(out, "stats", "dashboard.html")),
      "<html>stats</html>",
    );
    // A resource the repository does not have is skipped rather than fatal: an
    // optional asset must not fail a release build.
    assertEquals(
      runtime.statSync(join(out, "webui", "dist")).isDirectory,
      true,
    );
  } finally {
    await runtime.remove(root, { recursive: true });
  }
});
