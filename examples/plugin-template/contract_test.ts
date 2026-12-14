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

/**
 * Resolves the CLI to drive, or undefined when none is usable.
 *
 * A binary on `PATH` is not enough: a stale global install predating the
 * `plugin` command would fail the lifecycle instead of skipping it. Probe the
 * exact contract these tests exercise, in a throwaway config directory.
 */
function resolveCli(): string[] | undefined {
  const override = process.env["OPENSAC_BIN"];
  if (override !== undefined && override.trim() !== "") {
    return [override.trim()];
  }
  const probeDir = mkdtempSync(join(tmpdir(), "opensac-cli-probe-"));
  try {
    const output = execFileSync("opensac", ["plugin", "list", "--json"], {
      env: { ...process.env, OPENSAC_DIR: probeDir },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    JSON.parse(output);
    return ["opensac"];
  } catch {
    return undefined;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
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

// `test.skip` keeps the report honest: a fresh clone without the host CLI says
// "skipped", not "passed" for a body that never ran.
const contract = CLI === undefined ? test.skip : test;

contract(CASE, () => {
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

    const listed = JSON.parse(run(configDir, ["plugin", "list", "--json"])) as {
      plugins: Array<{ id: string; trusted: boolean }>;
    };
    const row = listed.plugins.find((entry) => entry.id === id);
    assert.ok(row !== undefined, "the installed plugin must be listed");
    assert.equal(row.trusted, true, "installing grants trust");

    run(configDir, ["plugin", "remove", id]);
    const after = JSON.parse(run(configDir, ["plugin", "list", "--json"])) as {
      plugins: Array<{ id: string }>;
    };
    assert.equal(
      after.plugins.some((entry) => entry.id === id),
      false,
      "removal must drop the package",
    );
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
