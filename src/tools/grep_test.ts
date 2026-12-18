// Additional contract and boundary tests for GrepTool. Performance scenarios live
// in scripts/bench_grep.ts so timing-sensitive measurements stay out of the unit
// suite.

import { runtime } from "../platform/runtime.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import * as path from "../compat/path.ts";
import { test } from "#testing";
import { createRegistry, GrepTool, type ToolContext } from "./mod.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";

const ctx: ToolContext = {};

function fixture(): { dir: string; tool: GrepTool } {
  const dir = runtime.makeTempDirSync();
  return { dir, tool: new GrepTool(createRegistry(dir, undefined)) };
}

function write(dir: string, name: string, text: string | Uint8Array): string {
  const file = path.join(dir, name);
  runtime.mkdirSync(path.dirname(file), { recursive: true });
  runtime.writeFileSync(file, text);
  return file;
}

function matchingLines(text: string): string[] {
  return text.split("\n").filter((line) => /:\d+:/.test(line));
}

async function expectRejects(
  fn: () => unknown,
  pattern: RegExp,
): Promise<void> {
  let error: unknown;
  try {
    await fn();
  } catch (err) {
    error = err;
  }
  assert(error instanceof Error, "expected the call to reject");
  assert(pattern.test(error.message), `unexpected error: ${error.message}`);
}

test("GrepTool rejects an empty pattern", async () => {
  const { tool } = fixture();
  await expectRejects(
    () => tool.execute(ctx, { pattern: "" }),
    /pattern is required/,
  );
  await expectRejects(() => tool.execute(ctx, {}), /pattern is required/);
});

test("GrepTool reports invalid paths", async () => {
  const { dir, tool } = fixture();
  await expectRejects(
    () => tool.execute(ctx, { pattern: "x", path: "missing" }),
    /invalid path:/,
  );
  await expectRejects(
    () => tool.execute(ctx, { pattern: "x", path: "bad\0path" }),
    /invalid path:/,
  );
  assert(dir.length > 0);
});

test("GrepTool preserves line numbers, ordering, and CRLF content", async () => {
  const { dir, tool } = fixture();
  write(dir, "lines.txt", "miss\r\nneedle one\r\nmiss\r\nneedle two\r\n");
  const result = await tool.execute(ctx, { pattern: "^needle", path: "." });
  assertEquals(matchingLines(result.text), [
    `${path.join(dir, "lines.txt")}:2:needle one`,
    `${path.join(dir, "lines.txt")}:4:needle two`,
  ]);
});

test("GrepTool searches a single file and applies include to its basename", async () => {
  const { dir, tool } = fixture();
  const file = write(dir, "one.txt", "needle\n");
  write(dir, "other.txt", "needle\n");
  const all = await tool.execute(ctx, { pattern: "needle", path: file });
  assertEquals(matchingLines(all.text), [`${file}:1:needle`]);
  const included = await tool.execute(ctx, {
    pattern: "needle",
    path: file,
    include: "*.txt",
  });
  assertEquals(matchingLines(included.text), [`${file}:1:needle`]);
  const excluded = await tool.execute(ctx, {
    pattern: "needle",
    path: file,
    include: "*.go",
  });
  assertEquals(excluded.text, "(no matches found)");
});

test("GrepTool defaults maxResults to 100 and truncates extra matches", async () => {
  const { dir, tool } = fixture();
  write(
    dir,
    "many.txt",
    Array.from({ length: 150 }, () => "needle").join("\n"),
  );
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertEquals(matchingLines(result.text).length, 100);
  assertStringIncludes(result.text, "truncated, showing first 100 results");
});

test("GrepTool treats non-positive and non-number maxResults as the default", async () => {
  const { dir, tool } = fixture();
  write(
    dir,
    "many.txt",
    Array.from({ length: 150 }, () => "needle").join("\n"),
  );
  for (const maxResults of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "3",
    null,
  ]) {
    const result = await tool.execute(ctx, {
      pattern: "needle",
      path: ".",
      maxResults,
    });
    assertEquals(
      matchingLines(result.text).length,
      100,
      `maxResults=${String(maxResults)}`,
    );
  }
});

test("GrepTool truncates a positive fractional maxResults before applying it", async () => {
  const { dir, tool } = fixture();
  write(dir, "many.txt", "needle\nneedle\nneedle\n");
  const result = await tool.execute(ctx, {
    pattern: "needle",
    path: ".",
    maxResults: 0.5,
  });
  assertEquals(matchingLines(result.text).length, 1);
  assertStringIncludes(result.text, "truncated, showing first 1 results");
});

test("GrepTool returns no matches without a truncation note when nothing matches", async () => {
  const { dir, tool } = fixture();
  write(dir, "one.txt", "nothing here\n");
  const result = await tool.execute(ctx, { pattern: "absent", path: "." });
  assertEquals(result.text, "(no matches found)");
});

test("GrepTool skips NUL bytes anywhere in the binary sniff window", async () => {
  const { dir, tool } = fixture();
  write(
    dir,
    "binary.txt",
    new TextEncoder().encode("x".repeat(8192) + "\0needle\n"),
  );
  write(dir, "text.txt", "needle\n");
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertEquals(matchingLines(result.text), [
    `${path.join(dir, "text.txt")}:1:needle`,
  ]);
});

test("GrepTool skips NUL bytes after the first 8KB instead of returning binary text", async () => {
  const { dir, tool } = fixture();
  write(
    dir,
    "late-binary.txt",
    new TextEncoder().encode("x".repeat(9000) + "\0needle\n"),
  );
  write(dir, "text.txt", "needle\n");
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertEquals(matchingLines(result.text), [
    `${path.join(dir, "text.txt")}:1:needle`,
  ]);
});

test("GrepTool honors nested ignore files and negated rules", async () => {
  const { dir, tool } = fixture();
  write(dir, ".ignore", "*.txt\n!keep.txt\n");
  write(dir, "nested/.gitignore", "ignored.go\n");
  write(dir, "keep.txt", "needle\n");
  write(dir, "drop.txt", "needle\n");
  write(dir, "nested/ignored.go", "needle\n");
  write(dir, "nested/kept.go", "needle\n");
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertEquals(matchingLines(result.text), [
    path.join(dir, "keep.txt") + ":1:needle",
    path.join(dir, "nested/kept.go") + ":1:needle",
  ]);
});

test("GrepTool does not follow hidden directories by default", async () => {
  const { dir, tool } = fixture();
  write(dir, ".hidden/needle.txt", "needle\n");
  write(dir, "visible/needle.txt", "needle\n");
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertEquals(matchingLines(result.text), [
    path.join(dir, "visible/needle.txt") + ":1:needle",
  ]);
});

test("GrepTool supports unanchored include patterns in nested directories", async () => {
  const { dir, tool } = fixture();
  write(dir, "one.ts", "needle\n");
  write(dir, "nested/two.ts", "needle\n");
  write(dir, "nested/three.js", "needle\n");
  const result = await tool.execute(ctx, {
    pattern: "needle",
    path: ".",
    include: "*.ts",
  });
  assertEquals(matchingLines(result.text).length, 2);
  assert(!result.text.includes("three.js"));
});

test("GrepTool reports an oversized-only search as skipped rather than failed", async () => {
  const { dir, tool } = fixture();
  write(dir, "huge.txt", "needle\n" + "x".repeat(16 * 1024 * 1024));
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertStringIncludes(result.text, "(no matches found)");
  assertStringIncludes(result.text, "skipped 1 files over 16MB");
});

test("GrepTool caps output by UTF-8 bytes rather than UTF-16 code units", async () => {
  const { dir, tool } = fixture();
  write(
    dir,
    "unicode.txt",
    Array.from({ length: 4 }, () => "界".repeat(60_000)).join("\n"),
  );
  const result = await tool.execute(ctx, { pattern: "界", path: "." });
  const lines = matchingLines(result.text);
  assert(lines.length > 0);
  assert(Buffer.byteLength(lines.join("\n"), "utf8") <= 200_000);
  assertStringIncludes(result.text, "truncated at 200000 bytes");
});

test("GrepTool reports truncation when one matching line exceeds the output cap", async () => {
  const { dir, tool } = fixture();
  write(dir, "long.txt", "needle " + "x".repeat(200_001) + "\n");
  const result = await tool.execute(ctx, { pattern: "needle", path: "." });
  assertStringIncludes(result.text, "truncated at 200000 bytes");
  assert(!result.text.includes("(no matches found)"));
});

test("GrepTool rejects cancellation during a scan", async () => {
  const { dir, tool } = fixture();
  for (let i = 0; i < 100; i++) write(dir, `file-${i}.txt`, "needle\n");
  const controller = new AbortController();
  const pending = tool.execute(
    { signal: controller.signal },
    { pattern: "needle", path: ".", maxResults: 1000 },
  );
  controller.abort();
  await expectRejects(() => pending, /abort/i);
  assert(dir.length > 0);
});

test("GrepTool falls back to literal search for oversized regex patterns", async () => {
  const { dir, tool } = fixture();
  const pattern = "a".repeat(513);
  write(dir, "one.txt", pattern + "\n");
  const result = await tool.execute(ctx, { pattern, path: "." });
  assertStringIncludes(
    result.text,
    "invalid regex; fell back to literal search",
  );
  assertStringIncludes(result.text, ":1:" + pattern);
});

test("GrepTool regex timeout fallback keeps file access checks", async () => {
  const dir = runtime.makeTempDirSync();
  const tool = new GrepTool(createRegistry(dir, undefined), {
    matchTimeoutMs: 200,
  });
  write(dir, "slow.txt", "a".repeat(40) + "!\n");
  const denied = write(dir, "denied.txt", "(a|a)+$\n");
  const checked: string[] = [];
  const sandbox = {
    checkFileAccess(target: string): Error | undefined {
      checked.push(target);
      return target === denied ? new Error("sandbox denies access") : undefined;
    },
  } as unknown as Sandbox;
  const result = await tool.execute(
    { runSandbox: sandbox },
    { pattern: "(a|a)+$", path: "." },
  );
  assertStringIncludes(result.text, "regex matching timed out");
  assert(!result.text.includes("denied.txt"));
  assert(checked.includes(denied));
});

test("GrepTool rejects cancellation before scanning", async () => {
  const { dir, tool } = fixture();
  write(dir, "one.txt", "needle\n");
  const controller = new AbortController();
  controller.abort();
  await expectRejects(
    () =>
      tool.execute(
        { signal: controller.signal },
        { pattern: "needle", path: "." },
      ),
    /abort/i,
  );
  assert(dir.length > 0);
});
