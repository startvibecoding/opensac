// Black-box lifecycle test for the example appearance package.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL(".", import.meta.url));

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
const contract = CLI === undefined ? test.skip : test;

contract("the appearance package installs, lists, and removes", () => {
  const manifest = JSON.parse(
    readFileSync(join(packageDir, "package.json"), "utf8"),
  ) as { opensac: { id: string; contributes: string[] } };
  const id = manifest.opensac.id;
  assert.deepEqual(manifest.opensac.contributes, ["appearance"]);
  const configDir = mkdtempSync(join(tmpdir(), "opensac-appearance-contract-"));
  try {
    const run = (args: string[]): string =>
      execFileSync(CLI![0]!, [...CLI!.slice(1), ...args], {
        env: { ...process.env, OPENSAC_DIR: configDir },
        encoding: "utf8",
      });
    const installed = JSON.parse(
      run(["plugin", "install", packageDir, "--json"]),
    ) as Record<string, unknown>;
    assert.equal(installed["installed"], id);
    const listed = JSON.parse(run(["plugin", "list", "--json"])) as {
      plugins: Array<{ id: string; trusted: boolean }>;
    };
    const row = listed.plugins.find((entry) => entry.id === id);
    assert.ok(row !== undefined);
    assert.equal(row.trusted, true);
    run(["plugin", "remove", id]);
    const after = JSON.parse(run(["plugin", "list", "--json"])) as {
      plugins: Array<{ id: string }>;
    };
    assert.equal(
      after.plugins.some((entry) => entry.id === id),
      false,
    );
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
