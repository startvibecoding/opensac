import process from "node:process";
import { fileURLToPath } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { resolve } from "../compat/path.ts";
import { assertEquals } from "../compat/assert.ts";
import { test } from "#testing";
import {
  nodeReentryArgs,
  nodeReentryExecArgs,
  nodeReentryScript,
} from "./node_entry.ts";

test("nodeReentryScript returns an existing source entry unchanged", () => {
  const sourceEntry = fileURLToPath(new URL("./main.ts", import.meta.url));
  assertEquals(nodeReentryScript(sourceEntry), sourceEntry);
});

test("nodeReentryScript falls back to the running script for a missing entry", () => {
  const missing = fileURLToPath(
    new URL("./does-not-exist.ts", import.meta.url),
  );
  const expected = process.argv[1] ?? fileURLToPath(import.meta.url);
  assertEquals(nodeReentryScript(missing), expected);
});

test("nodeReentryExecArgs forwards only module-resolution flags", () => {
  assertEquals(
    nodeReentryExecArgs([
      "--import",
      "/abs/preload.mjs",
      "--conditions",
      "opensac",
      "--inspect=127.0.0.1:9229",
      "--test",
      "--cpu-prof",
    ]),
    ["--import", "/abs/preload.mjs", "--conditions", "opensac"],
  );
});

test("nodeReentryExecArgs keeps inline and experimental loader flags", () => {
  assertEquals(
    nodeReentryExecArgs([
      "--import=/abs/preload.mjs",
      "--experimental-strip-types",
      "--import",
      "file:///x/trailing.mjs",
    ]),
    [
      "--import=/abs/preload.mjs",
      "--experimental-strip-types",
      "--import",
      "file:///x/trailing.mjs",
    ],
  );
});

test("nodeReentryExecArgs makes a relative module specifier absolute", () => {
  // An MCP child is spawned in the session work directory, so the parent's
  // cwd-relative `--import` has to be resolved before it is forwarded.
  const expected = resolve(nodeRuntime.cwd(), "./scripts/test/preload.mjs");
  assertEquals(
    nodeReentryExecArgs(["--import", "./scripts/test/preload.mjs"]),
    ["--import", expected],
  );
  assertEquals(nodeReentryExecArgs(["--import=./scripts/test/preload.mjs"]), [
    `--import=${expected}`,
  ]);
  // A non-path flag keeps its value verbatim.
  assertEquals(nodeReentryExecArgs(["--conditions", "opensac"]), [
    "--conditions",
    "opensac",
  ]);
});

test("nodeReentryExecArgs keeps a bare module specifier bare", () => {
  // `node --import tsx` is a common way to run TypeScript. The child resolves a
  // package from its own module paths, so rewriting the value against this
  // process's cwd would invent a path that does not exist.
  assertEquals(nodeReentryExecArgs(["--import", "tsx"]), ["--import", "tsx"]);
  assertEquals(nodeReentryExecArgs(["--import=tsx/esm"]), ["--import=tsx/esm"]);
  assertEquals(nodeReentryExecArgs(["--loader", "@scope/loader"]), [
    "--loader",
    "@scope/loader",
  ]);
  // Path-like values are still resolved: the child may run in another cwd.
  const expected = resolve(nodeRuntime.cwd(), "./preload.mjs");
  assertEquals(nodeReentryExecArgs(["--require", "./preload.mjs"]), [
    "--require",
    expected,
  ]);
});

test("nodeReentryArgs prefixes the entry script with the loader flags", () => {
  const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
  assertEquals(nodeReentryArgs(entry, ["--import", "/abs/preload.mjs"]), [
    "--import",
    "/abs/preload.mjs",
    entry,
  ]);
  assertEquals(nodeReentryArgs(entry, []), [entry]);
});
