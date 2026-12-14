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

/** The newest mtime under a file or directory tree, or 0 when unreadable. */
function newestMtime(path: string): number {
  let newest = 0;
  try {
    const info = nodeRuntime.statSync(path);
    if (!info.isDirectory) return info.mtime?.getTime() ?? 0;
    for (const entry of nodeRuntime.readDirSync(path)) {
      // Tests never reach the bundle, so editing one must not mark it stale.
      if (entry.name.endsWith("_test.ts") || entry.name.endsWith("_test.tsx"))
        continue;
      newest = Math.max(newest, newestMtime(join(path, entry.name)));
    }
  } catch {
    return newest;
  }
  return newest;
}

/** The bundled CLI this test drives, or undefined when it was not built. */
function publishedBundle(): string | undefined {
  const candidate = join(repoDir(), "dist", "node", "bin", "opensac.js");
  try {
    const bundle = nodeRuntime.statSync(candidate);
    if (!bundle.isFile) return undefined;
    // A source checkout can carry a `dist/node` left behind by an older build.
    // Driving it would test neither the published contract nor the current
    // sources, so an outdated bundle counts as "not built" and skips.
    const sourceMtime = Math.max(
      newestMtime(join(repoDir(), "src")),
      newestMtime(join(repoDir(), "sdk")),
      newestMtime(join(repoDir(), "package.json")),
    );
    const bundleMtime = bundle.mtime?.getTime() ?? 0;
    if (bundleMtime === 0 || bundleMtime < sourceMtime) return undefined;
    return candidate;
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

      // Discovery sees it, and the trust record says it may be loaded. The
      // list leads with the built-in layer — the capabilities this build
      // compiles in — so the package is found by id rather than position.
      const listed = runBundle(bundle, configDir, ["plugin", "list", "--json"]);
      assertEquals(listed.code, 0, listed.stderr);
      const rows = (
        JSON.parse(listed.stdout) as {
          plugins: Array<Record<string, unknown>>;
        }
      ).plugins;
      const pilot = rows.find((row) => row["id"] === "acme.pilot");
      assertEquals(pilot?.["source"], "global");
      assertEquals(pilot?.["trusted"], true);
      // The compiled-in layer travels with the published bundle too: a
      // distributed CLI must describe the capabilities it actually runs.
      const builtins = rows.filter((row) => row["source"] === "builtin");
      assert(
        builtins.length > 0,
        "the published bundle's list must carry the built-in capabilities",
      );
      assert(
        builtins.every((row) => row["trusted"] === true),
        "a compiled-in capability is trusted by construction",
      );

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
      // The built-in layer always leads the list; removal must drop the package.
      assertEquals(
        (
          JSON.parse(after.stdout) as {
            plugins: Array<Record<string, unknown>>;
          }
        ).plugins.filter((row) => row["source"] !== "builtin"),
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
    // ESM has no directory-index resolution: the module root has to name its
    // `mod.ts`, or Node rejects the subpath with ERR_UNSUPPORTED_DIR_IMPORT.
    assertEquals(manifest.exports["./sdk/plugin"], "./sdk/plugin/mod.ts");
    // And the files it promises must really be in the tarball layout.
    assertEquals(
      nodeRuntime.statSync(join(packageDir, "sdk", "plugin", "types.ts"))
        .isFile,
      true,
    );
  },
);

test.skipIf(
  BUNDLE === undefined,
  "the published SDK subpath actually resolves for a plugin author",
  () => {
    // The manifest assertions above are necessary but not sufficient: the first
    // P3 draft mapped `./sdk/*` to `./sdk/*`, so `opensac/sdk/plugin` pointed at
    // a directory and Node rejected it with ERR_UNSUPPORTED_DIR_IMPORT. A
    // self-reference from inside the package exercises the real export map and
    // file layout without installing anything.
    const packageDir = join(repoDir(), "dist", "node");
    const result = new nodeRuntime.Command(process.execPath, {
      args: [
        "--input-type=module",
        "-e",
        'const sdk = await import("opensac-installer/sdk/plugin"); console.log(sdk.PLUGIN_API_VERSION);',
      ],
      cwd: packageDir,
      stdout: "piped",
      stderr: "piped",
    }).outputSync();
    const stderr = new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, stderr);
    assertEquals(new TextDecoder().decode(result.stdout).trim(), "1");
  },
);
