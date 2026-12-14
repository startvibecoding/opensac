// Builds the platform-independent npm package (a single ESM bundle) from the
// TypeScript sources with esbuild. The repository uses only `node:` builtins and
// npm packages, and the published artifact is plain JS that runs on Node
// (>= 22.18, for `node:sqlite` and `import.meta.main`).
//
// esbuild resolves the project's imports natively: `node:` builtins and npm
// packages are left external (declared as dependencies), and the project-owned
// modules under `src/` resolve through their relative import paths. The Node
// runtime helpers come from `src/platform/runtime.ts`, which is bundled into the
// artifact.
//
// Run: `npm run build:node` (output: dist/node). This does NOT publish.

import { runtime as nodeRuntime } from "../src/platform/runtime.ts";
import * as esbuild from "esbuild";
import { dirname, fromFileUrl, join, resolve } from "../src/compat/path.ts";
import { resolveBuildVersion, toPackageVersion } from "./version.ts";

/**
 * npm package name of the platform-independent package. The bare `opensac` is
 * rejected by npm as too similar to `openai`, so the name stays
 * `opensac-installer`; the installed command is still `opensac` (see `bin`).
 */
export const NODE_PACKAGE_NAME = "opensac-installer";

/** Prefixes a package name with an npm scope (`@owner`), or returns it as-is. */
export function scopedPackageName(name: string, scope?: string): string {
  const trimmed = (scope ?? "").trim();
  if (trimmed === "") return name;
  const withAt = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  return `${withAt}/${name}`;
}

/** npm packages kept external (installed by the consumer, not bundled). */
const EXTERNAL = [
  "@deepseek-ai/cordis",
  "ink",
  "react",
  "react-dom",
  "imagescript",
  "@jsquash/webp",
  "ws",
  "undici",
  "yaml",
];

/** Runtime resources copied beside the bundle; paths are relative to `src/`. */
const ASSETS: readonly string[] = [
  "src/stats/dashboard.html",
  "src/stats/opensac.png",
  "src/stats/opensac-small.ico",
  "src/context/tokenizerdata",
  "src/platform/busybox_assets",
  // The WebUI bundle the `opensac web` entry serves. It is a build artifact of
  // `npm run webui:storyboard`; shipping it is what makes an installed CLI able
  // to serve the WebUI at all, instead of reporting a missing bundle.
  "webui/dist",
  // The public SDK a third-party plugin compiles against. Proposal §11 risk 5
  // asked for this to be verified before P2: a plugin author must be able to
  // depend on `opensac/sdk/plugin` from the published package, not on a path in
  // this repository, or "one published SDK" is only true for in-repo code.
  "sdk",
];

const REPO_DIR = resolve(fromFileUrl(new URL("..", import.meta.url)));
const OUT_DIR = join(REPO_DIR, "dist", "node");
const OUT_BIN = join(OUT_DIR, "bin", "opensac.js");

/** Metadata for the generated package manifest. */
export function nodePackageJson(version: string, name = NODE_PACKAGE_NAME) {
  return {
    name,
    version,
    description:
      "AI coding assistant for the terminal. One package, many providers.",
    type: "module",
    license: "MIT",
    repository: {
      type: "git",
      url: "https://gitee.com/startvibecoding/opensac.git",
    },
    keywords: ["ai", "coding", "assistant", "terminal", "cli", "agent", "llm"],
    engines: { node: ">=22.18.0" },
    bin: { opensac: "bin/opensac.js" },
    files: [
      "bin/",
      "stats/",
      "context/",
      "platform/",
      "webui/",
      "sdk/",
      "README.md",
    ],
    // Additive subpaths: the CLI stays the default export, and the public SDK
    // and the served WebUI stay reachable without opening the whole package up.
    //
    // The module roots need explicit entries because ESM has no directory-index
    // resolution: `opensac/sdk/plugin` must map to `sdk/plugin/mod.ts`, not to
    // the `sdk/plugin` directory (which Node rejects with
    // ERR_UNSUPPORTED_DIR_IMPORT). The wildcard stays for explicitly
    // extensioned files such as `sdk/plugin/types.ts`.
    exports: {
      ".": "./bin/opensac.js",
      "./sdk/plugin": "./sdk/plugin/mod.ts",
      "./sdk/agent": "./sdk/agent/mod.ts",
      "./sdk/events": "./sdk/events/mod.ts",
      "./sdk/*": "./sdk/*",
      "./webui/*": "./webui/*",
      "./package.json": "./package.json",
    },
    dependencies: {
      "@deepseek-ai/cordis": "^4.2.0",
      "@jsquash/webp": "^1",
      imagescript: "^1",
      ink: "^5",
      react: "^18",
      undici: "^6",
      ws: "^8",
      yaml: "^2",
    },
  };
}

/**
 * The resource copies one package build performs, as `from`/`to` pairs.
 *
 * A `src/` prefix is stripped so the published layout puts a resource at the
 * package root (`src/stats/dashboard.html` → `stats/dashboard.html`), which is
 * where `resourceUrl` resolves it from the bundle. Everything else keeps its
 * repository-relative path, which is how `webui/dist` lands at
 * `<package>/webui/dist` for the `opensac web` entry.
 */
export function assetCopies(
  repoDir: string,
  outDir: string,
): Array<{ from: string; to: string }> {
  return ASSETS.map((rel) => {
    const relativeToRoot = rel.startsWith("src/")
      ? rel.slice("src/".length)
      : rel;
    return {
      from: join(repoDir, rel),
      to: join(outDir, relativeToRoot),
    };
  });
}

/** Copies `ASSETS` to the package root (stripping the leading `src/`). */
export async function copyAssets(
  repoDir: string,
  outDir: string,
): Promise<void> {
  for (const copy of assetCopies(repoDir, outDir)) {
    await copyResource(copy.from, copy.to, copy.from === join(repoDir, "sdk"));
  }
}

/**
 * Copies one asset tree. `skipTests` drops this repository's test files from the
 * copy: the published SDK ships the contract a plugin compiles against, not the
 * suite that guards it — a plugin author installing the package should not
 * receive another project's tests.
 */
async function copyResource(
  src: string,
  dest: string,
  skipTests = false,
): Promise<void> {
  if (skipTests && src.endsWith("_test.ts")) return;
  const info = await nodeRuntime.stat(src).catch(() => null);
  if (info === null) return;
  if (info.isDirectory) {
    await nodeRuntime.mkdir(dest, { recursive: true });
    for await (const entry of nodeRuntime.readDir(src)) {
      await copyResource(
        join(src, entry.name),
        join(dest, entry.name),
        skipTests,
      );
    }
  } else {
    await nodeRuntime.mkdir(dirname(dest), { recursive: true });
    await nodeRuntime.copyFile(src, dest);
  }
}

async function main(): Promise<void> {
  let scope = "";
  for (const arg of nodeRuntime.args) {
    if (arg.startsWith("--scope=")) scope = arg.slice("--scope=".length);
  }
  const version = toPackageVersion(await resolveBuildVersion(REPO_DIR));
  if (version === "") {
    console.error(
      "Cannot determine a package version: no `v*` git tag and no package.json version",
    );
    nodeRuntime.exit(1);
  }
  const name = scopedPackageName(NODE_PACKAGE_NAME, scope);
  console.error(`Building ${name}@${version} (Node/npm, esbuild) ...`);

  await nodeRuntime.remove(OUT_DIR, { recursive: true }).catch(() => {});
  await nodeRuntime.mkdir(join(OUT_DIR, "bin"), { recursive: true });

  await esbuild.build({
    entryPoints: [join(REPO_DIR, "src/main.ts")],
    outfile: OUT_BIN,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    external: EXTERNAL,
    // Bake the release version into the bundle as a constant instead of
    // mutating process.env: the banner used to set OPENSAC_BUILD_VERSION, which
    // every Bash/tool child inherited and mistook for its own build identity.
    // The bundle's main guard uses `import.meta.main`, which Node provides
    // natively and needs no define.
    define: {
      __OPENSAC_BUILD_VERSION__: JSON.stringify(version),
    },
    banner: {
      js: "#!/usr/bin/env node",
    },
    legalComments: "none",
    logLevel: "info",
  });

  await nodeRuntime.chmod(OUT_BIN, 0o755);
  await copyAssets(REPO_DIR, OUT_DIR);
  await nodeRuntime.copyFile(
    join(REPO_DIR, "README.md"),
    join(OUT_DIR, "README.md"),
  );
  await nodeRuntime.writeTextFile(
    join(OUT_DIR, "package.json"),
    `${JSON.stringify(nodePackageJson(version, name), null, 2)}\n`,
  );
  console.error(`Wrote ${OUT_DIR}`);
}

if (import.meta.main) await main();
