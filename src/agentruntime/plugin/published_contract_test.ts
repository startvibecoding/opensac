// The published-package plugin contract (P3 acceptance).
//
// The proposal's P3 acceptance is that a pilot plugin can be released without
// modifying this repository, and that its host contract is tested against the
// *published* `opensac-installer`, not against the source tree it was developed
// next to. This file is that test: it runs the real bundled CLI out of
// `dist/node/`, installs a fixture plugin package from an out-of-tree directory,
// and asserts the lifecycle the package actually ships — install, discover,
// trust, remove.
//
// The test skips itself when the bundle has not been built, because a source
// checkout has no `dist/node/` by design. CI builds the package before running
// it (see the step after "Build the Node package" in `.github/workflows/ci.yml`),
// so the published artifact is what is proven there.

import { assertEquals, assert } from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { test } from "#testing";

/** The repository root, from this file's `src/agentruntime/plugin/` location. */
function repoDir(): string {
  return join(new URL("../../../", import.meta.url).pathname);
}

/** The bundled CLI this test drives, or undefined when it was not built. */
function publishedBundle(): string | undefined {
  const candidate = join(repoDir(), "dist", "node", "bin", "opensac.js");
  try {
    if (nodeRuntime.statSync(candidate).isFile) return candidate;
  } catch {
    // Not built: the test skips rather than failing.
  }
  return undefined;
}

/** One out-of-tree plugin package that only uses the published SDK contract. */
function writeFixturePlugin(dir: string): string {
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/opensac-pilot",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: "acme.pilot",
          entry: "./plugin.mjs",
          apiVersion: 1,
          contributes: ["tools", "hooks", "events"],
          hooks: ["beforeToolCall"],
        },
      },
      null,
      2,
    )}\n`,
  );
  // Plain ESM against the public contract only: no repository import, no
  // TypeScript, nothing that would tie the plugin to this tree.
  nodeRuntime.writeTextFileSync(
    join(dir, "plugin.mjs"),
    [
      "export function register(ctx) {",
      "  ctx.hooks.contribute('beforeToolCall', {",
      "    id: 'audit',",
      "    run: () => undefined,",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
  return dir;
}

/** Runs the bundled CLI with an isolated configuration directory. */
function runBundle(
  bundle: string,
  configDir: string,
  args: string[],
): { code: number; stdout: string; stderr: string } {
  const result = new nodeRuntime.Command(process.execPath, {
    args: [bundle, ...args],
    env: { ...process.env, OPENSAC_DIR: configDir },
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

const BUNDLE = publishedBundle();

test.skipIf(
  BUNDLE === undefined,
  "a pilot plugin installs, is discovered, and is removed by the published CLI",
  () => {
    const bundle = BUNDLE!;
    const configDir = nodeRuntime.makeTempDirSync({
      prefix: "opensac-published-plugin-",
    });
    const source = writeFixturePlugin(
      nodeRuntime.makeTempDirSync({ prefix: "opensac-pilot-package-" }),
    );
    try {
      // Installing from an out-of-tree directory writes the package into the
      // global plugin directory and grants it trust — the one writer of trust.
      const installed = runBundle(bundle, configDir, [
        "plugin",
        "install",
        source,
        "--json",
      ]);
      assertEquals(installed.code, 0, installed.stderr);
      const payload = JSON.parse(installed.stdout) as Record<string, unknown>;
      assertEquals(payload["installed"], "acme.pilot");
      assertEquals(payload["source"], "directory");

      // Discovery sees it, and the trust record says it may be loaded.
      const listed = runBundle(bundle, configDir, ["plugin", "list", "--json"]);
      assertEquals(listed.code, 0, listed.stderr);
      const rows = (
        JSON.parse(listed.stdout) as {
          plugins: Array<Record<string, unknown>>;
        }
      ).plugins;
      assertEquals(rows.length, 1);
      assertEquals(rows[0]["id"], "acme.pilot");
      assertEquals(rows[0]["source"], "global");
      assertEquals(rows[0]["trusted"], true);

      // The package really landed inside the global plugin directory, which is
      // where the host discovers it from.
      const packageDir = join(configDir, "plugins", "acme.pilot");
      assertEquals(
        nodeRuntime.statSync(join(packageDir, "plugin.mjs")).isFile,
        true,
      );

      // Removing it drops both the package and the trust, so a reinstall is a
      // fresh decision rather than an inherited one.
      const removed = runBundle(bundle, configDir, [
        "plugin",
        "remove",
        "acme.pilot",
        "--json",
      ]);
      assertEquals(removed.code, 0, removed.stderr);
      const after = runBundle(bundle, configDir, ["plugin", "list", "--json"]);
      assertEquals(after.code, 0, after.stderr);
      assertEquals(
        (
          JSON.parse(after.stdout) as {
            plugins: Array<Record<string, unknown>>;
          }
        ).plugins,
        [],
      );
    } finally {
      nodeRuntime.removeSync(configDir, { recursive: true });
      nodeRuntime.removeSync(source, { recursive: true });
    }
  },
);

test.skipIf(
  BUNDLE === undefined,
  "the published package ships the public SDK a plugin compiles against",
  () => {
    const packageDir = join(repoDir(), "dist", "node");
    const manifest = JSON.parse(
      nodeRuntime.readTextFileSync(join(packageDir, "package.json")),
    ) as { files: string[]; exports: Record<string, string> };
    assert(
      manifest.files.includes("sdk/"),
      `the published package does not ship the SDK: ${manifest.files.join(", ")}`,
    );
    // Proposal §11 risk 5: a plugin author resolves `opensac/sdk/plugin`, so the
    // subpath must exist in the published manifest, not only in this repository.
    assertEquals(manifest.exports["./sdk/*"], "./sdk/*");
    // And the files it promises must really be in the tarball layout.
    assertEquals(
      nodeRuntime.statSync(join(packageDir, "sdk", "plugin", "types.ts"))
        .isFile,
      true,
    );
  },
);
