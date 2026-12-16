// Tests for the collapsed tool-row summary used by the conversation screen.

import { assertEquals } from "../../src/compat/assert.ts";
import { test } from "#testing";
import type { TranscriptRow } from "./transcript.ts";
import { toolSummary } from "./tool_display.ts";

function row(partial: Partial<TranscriptRow>): TranscriptRow {
  return {
    id: "tool-1",
    role: "tool",
    kind: "tool_call",
    text: "",
    streaming: false,
    failed: false,
    ...partial,
  };
}

test("bash summary prefers the AI-provided desc over output and command", () => {
  const bash = row({
    toolName: "bash",
    toolArgs: { command: "npm test", desc: "Run the test suite" },
    text: "file.txt",
  });
  assertEquals(toolSummary(bash), "Run the test suite — npm test");
});

test("bash summary falls back to output when desc is absent", () => {
  const bash = row({
    toolName: "bash",
    toolArgs: { command: "ls" },
    text: "file.txt",
  });
  assertEquals(toolSummary(bash), "file.txt");
});

test("non-bash tool summaries keep their existing behavior", () => {
  const read = row({
    toolName: "read",
    toolArgs: { path: "src/a.ts" },
  });
  assertEquals(toolSummary(read), "src/a.ts");
});

test("file and search tools summarize their arguments before raw output", () => {
  assertEquals(
    toolSummary(
      row({
        toolName: "read",
        toolArgs: { path: "src/a.ts" },
        text: "1\tconst a = 1;\n",
      }),
    ),
    "src/a.ts",
  );
  assertEquals(
    toolSummary(
      row({
        toolName: "grep",
        toolArgs: { pattern: "TODO", path: "src" },
        text: "src/a.ts:1:TODO",
      }),
    ),
    "TODO — src",
  );
  assertEquals(
    toolSummary(
      row({ toolName: "find", toolArgs: { pattern: "*.ts" }, text: "a.ts" }),
    ),
    "*.ts",
  );
});
