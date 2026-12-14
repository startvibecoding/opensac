// Tests for the npm distribution channel (proposal §8).
//
// The network boundary is not exercised here: what is pinned is everything the
// host decides *around* npm — which program runs on this platform, what package
// name a spec refers to, and when an argument is a specifier rather than a path.

import { assertEquals, assert } from "../../compat/assert.ts";
import { test } from "#testing";
import {
  looksLikeNpmSpec,
  npmCliScript,
  npmProgram,
  npmSpecPackageName,
} from "./npm_source.ts";

test("a spec's package name drops its version range", () => {
  assertEquals(
    npmSpecPackageName("@acme/opensac-search"),
    "@acme/opensac-search",
  );
  assertEquals(
    npmSpecPackageName("@acme/opensac-search@1.2.3"),
    "@acme/opensac-search",
  );
  assertEquals(
    npmSpecPackageName("@acme/opensac-search@^1.0.0"),
    "@acme/opensac-search",
  );
  assertEquals(npmSpecPackageName("opensac-search"), "opensac-search");
  assertEquals(npmSpecPackageName("opensac-search@1.0.0"), "opensac-search");
  assertEquals(npmSpecPackageName("opensac-search@^1.0.0"), "opensac-search");
  assertEquals(
    npmSpecPackageName("  opensac-search@1.0.0  "),
    "opensac-search",
  );
  assertEquals(npmSpecPackageName(""), "");
  // A scope with no name is not a spec the host can install.
  assertEquals(npmSpecPackageName("@acme"), "@acme");
});

test("an existing directory is a local package, anything else is a spec", () => {
  const directories = new Set(["./my-plugin", "/abs/my-plugin"]);
  const existing = (path: string) =>
    directories.has(path) || path === "./my-plugin.tgz";
  const isDirectory = (path: string) => directories.has(path);
  assertEquals(looksLikeNpmSpec("./my-plugin", existing, isDirectory), false);
  assertEquals(
    looksLikeNpmSpec("/abs/my-plugin", existing, isDirectory),
    false,
  );
  // A downloaded tarball is a spec: npm installs it as readily as a version.
  assertEquals(
    looksLikeNpmSpec("./my-plugin.tgz", existing, isDirectory),
    true,
  );
  assertEquals(
    looksLikeNpmSpec("@acme/opensac-search", existing, isDirectory),
    true,
  );
  assertEquals(
    looksLikeNpmSpec("opensac-search@1.0.0", existing, isDirectory),
    true,
  );
  assertEquals(looksLikeNpmSpec("opensac-search", existing, isDirectory), true);
  assertEquals(looksLikeNpmSpec("   ", existing, isDirectory), false);
});

test("the npm program is runnable on this platform", () => {
  const program = npmProgram();
  assert(program.command !== "");
  // On POSIX npm is invoked directly; on Windows it is the CLI script run by
  // this Node, because a `.cmd` shim cannot be spawned without a shell.
  if (process.platform === "win32") {
    assertEquals(program.prefix.length, 1);
    assert(program.prefix[0].endsWith("npm-cli.js"));
  } else {
    assertEquals(program.command, "npm");
    assertEquals(program.prefix, []);
  }
});

test("the npm CLI script is found beside Node when the layout has it", () => {
  // Not every installation ships the script in a location this process can
  // name; when it does, it must be a real file.
  const cli = npmCliScript();
  if (cli !== undefined) {
    assert(cli.endsWith("npm-cli.js"));
  }
});
