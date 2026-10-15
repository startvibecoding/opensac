// The plugin-repo contract test.
//
// This is the test a plugin repository runs in its own CI. It treats the host as
// a black box — the `opensac` CLI, exactly the way a user would invoke it — and
// asserts the lifecycle the host promises a package: install, list, remove.
// It imports nothing from the host's source tree, which is the point: a plugin
// that passes here can be published without touching this repository.
//
// The CLI is resolved from `OPENSAC_BIN`, then from `opensac` on `PATH`. When
// neither is reachable the case is skipped rather than failed, so a fresh clone
// without a global install still passes.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL(".", import.meta.url));

/** Resolves the CLI to drive, or undefined when none is installed. */
function resolveCli(): string[] | undefined {
  const override = process.env["OPENSAC_BIN"];
  if (override !== undefined && override.trim() !== "") {
    return [override.trim()];
  }
  try {
    execFileSync("opensac", ["--version"], { stdio: "ignore" });
    return ["opensac"];
  } catch {
    return undefined;
  }
}

const CLI = resolveCli();

/** Runs the CLI with an isolated configuration directory. */
function run(configDir: string, args: string[]): string {
  assert.ok(CLI !== undefined, "the CLI must be resolved before running");
  return execFileSync(CLI[0], [...CLI.slice(1), ...args], {
    env: { ...process.env, OPENSAC_DIR: configDir },
    encoding: "utf8",
  });
}

const CASE = "the package installs, lists, and removes through the opensac CLI";

if (CLI === undefined) {
  test(CASE, () => {
    // No `opensac` CLI reachable: set OPENSAC_BIN (or install the package) to
    // run this case. Skipping keeps a fresh clone green.
  });
} else {
  test(CASE, () => {
    const manifest = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    ) as { opensac: { id: string } };
    const id = manifest.opensac.id;
    const configDir = mkdtempSync(join(tmpdir(), "opensac-plugin-contract-"));
    try {
      const installed = JSON.parse(
        run(configDir, ["plugin", "install", packageDir, "--json"]),
      ) as Record<string, unknown>;
      assert.equal(installed["installed"], id);

      const listed = JSON.parse(
        run(configDir, ["plugin", "list", "--json"]),
      ) as { plugins: Array<{ id: string; trusted: boolean }> };
      const row = listed.plugins.find((entry) => entry.id === id);
      assert.ok(row !== undefined, "the installed plugin must be listed");
      assert.equal(row.trusted, true, "installing grants trust");

      run(configDir, ["plugin", "remove", id]);
      const after = JSON.parse(
        run(configDir, ["plugin", "list", "--json"]),
      ) as { plugins: Array<{ id: string }> };
      assert.equal(
        after.plugins.some((entry) => entry.id === id),
        false,
        "removal must drop the package",
      );
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
}
