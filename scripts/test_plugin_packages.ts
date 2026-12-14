// Runs the example plugin packages' own contract tests against the bundled CLI.
//
// P3's acceptance is "a pilot plugin can be released without modifying this
// repository" (proposal §8/§10). Each package under `examples/` therefore owns a
// `contract_test.ts` that treats `opensac` as a black box: it imports nothing
// from `src/`, resolves the CLI from `OPENSAC_BIN`, and asserts the lifecycle
// the host promises a third-party package (install → list → remove).
//
// This driver is the CI seam. It points those tests at the artifact users
// install (`dist/node/bin/opensac.js`), not at a global CLI, so a change to the
// published package fails here even when the source tree tests still pass. It
// also copies each package to a temporary directory and type-checks it with the
// bundled `sdk/` as its only OpenSAC dependency, so the published export map is
// proven rather than assumed.
//
// Run: `npm run test:plugins` (after `npm run build:node`).

import { runtime as nodeRuntime } from "../src/platform/runtime.ts";
import { fromFileUrl, join } from "../src/compat/path.ts";

const REPO_DIR = fromFileUrl(new URL("..", import.meta.url));

/** The example packages whose contract tests run in CI. */
export const PLUGIN_PACKAGES: readonly string[] = [
  "examples/plugin-template",
  "examples/plugins/agent-todo",
  "examples/plugins/clock",
  "examples/plugins/appearance-aurora",
];

/** The bundled CLI those tests drive. */
export function publishedBundle(repoDir = REPO_DIR): string {
  return join(repoDir, "dist", "node", "bin", "opensac.js");
}

/** The package directory whose `sdk/` a plugin compiles against. */
export function publishedPackageDir(repoDir = REPO_DIR): string {
  return join(repoDir, "dist", "node");
}

function isFile(path: string): boolean {
  try {
    return nodeRuntime.statSync(path).isFile;
  } catch {
    return false;
  }
}

function copyTree(from: string, to: string): void {
  nodeRuntime.mkdirSync(to, { recursive: true });
  for (const entry of nodeRuntime.readDirSync(from)) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory) {
      copyTree(source, target);
    } else if (entry.isFile) {
      nodeRuntime.copyFileSync(source, target);
    }
  }
}

/** Runs one package's contract test; returns its exit code. */
function runContract(
  repoDir: string,
  packageDir: string,
  bundle: string,
): number {
  const result = new nodeRuntime.Command(process.execPath, {
    args: ["--test", "contract_test.ts"],
    cwd: join(repoDir, packageDir),
    env: { ...process.env, OPENSAC_BIN: bundle },
    stdout: "inherit",
    stderr: "inherit",
  }).outputSync();
  return result.code;
}

/**
 * Type-checks one package outside this repository, with the bundled package
 * installed under the alias a plugin author uses (`opensac`). The platform's
 * junction default keeps this working on Windows without elevation.
 */
function typecheckPackage(
  repoDir: string,
  packageDir: string,
  packageRoot: string,
): number {
  const temp = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-types-" });
  try {
    copyTree(join(repoDir, packageDir), temp);
    const modules = join(temp, "node_modules");
    const types = join(modules, "@types");
    nodeRuntime.mkdirSync(types, { recursive: true });
    nodeRuntime.symlinkSync(packageRoot, join(modules, "opensac"));
    nodeRuntime.symlinkSync(
      join(repoDir, "node_modules", "@types", "node"),
      join(types, "node"),
    );
    const tsc = join(
      repoDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    const result = new nodeRuntime.Command(tsc, {
      args: ["-p", "tsconfig.json"],
      cwd: temp,
      stdout: "inherit",
      stderr: "inherit",
    }).outputSync();
    return result.code;
  } finally {
    nodeRuntime.removeSync(temp, { recursive: true });
  }
}

if (import.meta.main) {
  const bundle = publishedBundle();
  const packageRoot = publishedPackageDir();
  if (!isFile(bundle)) {
    console.error(
      `test_plugin_packages: ${bundle} is missing; run \`npm run build:node\` first`,
    );
    process.exitCode = 1;
  } else {
    let failed = 0;
    for (const packageDir of PLUGIN_PACKAGES) {
      console.log(`\n▶ ${packageDir} against the published bundle`);
      if (runContract(REPO_DIR, packageDir, bundle) !== 0) {
        failed += 1;
        console.error(`✗ ${packageDir} (contract)`);
        continue;
      }
      console.log(`▶ ${packageDir} type-checks against the published sdk/`);
      if (typecheckPackage(REPO_DIR, packageDir, packageRoot) !== 0) {
        failed += 1;
        console.error(`✗ ${packageDir} (type check)`);
      }
    }
    if (failed > 0) {
      console.error(`\n${failed} plugin package check(s) failed`);
      process.exitCode = 1;
    } else {
      console.log(
        `\n✓ ${PLUGIN_PACKAGES.length} plugin package contracts passed`,
      );
    }
  }
}
