import process from "node:process";
import { fileURLToPath } from "../compat/path.ts";
import { assertEquals } from "../compat/assert.ts";
import { test } from "#testing";
import { nodeReentryScript } from "./node_entry.ts";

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
