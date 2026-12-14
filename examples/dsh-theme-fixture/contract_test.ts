// Black-box lifecycle test for the declarative dsh theme fixture.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL(".", import.meta.url));
const override = process.env["OPENSAC_BIN"];
const CLI =
  override !== undefined && override.trim() !== ""
    ? [override.trim()]
    : undefined;
const contract = CLI === undefined ? test.skip : test;

contract("the dsh declarative fixture installs and lists", () => {
  const configDir = mkdtempSync(join(tmpdir(), "opensac-dsh-theme-fixture-"));
  try {
    const run = (args: string[]): string =>
      execFileSync(CLI![0]!, [...CLI!.slice(1), ...args], {
        env: { ...process.env, OPENSAC_DIR: configDir },
        encoding: "utf8",
      });
    const installed = JSON.parse(
      run(["plugin", "install", packageDir, "--json"]),
    ) as Record<string, unknown>;
    assert.equal(typeof installed["installed"], "string");
    const listed = JSON.parse(run(["plugin", "list", "--json"])) as {
      plugins: Array<{ id: string; contributes: string[] }>;
    };
    assert.ok(
      listed.plugins.some((entry) => entry.contributes.includes("cordis")),
    );
    run(["plugin", "remove", String(installed["installed"])]);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
