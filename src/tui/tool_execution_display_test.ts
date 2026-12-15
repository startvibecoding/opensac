// Focused tests for the live activity-row labels: every tool shows the
// single-line call it is about to run after the tool name
// (`bash: cd src & ls`, `read: src/main.ts`).

import { assertEquals } from "../compat/assert.ts";
import React from "react";
import { render } from "ink";
import { CompactToolRow, toolCallLabel } from "./tool_execution_display.tsx";
import { displayWidth } from "./formatters.ts";
import { stripANSI } from "./renderutil.ts";
import { test } from "#testing";

test("toolCallLabel shows the whole bash command, not just its first word", () => {
  assertEquals(
    toolCallLabel("bash", { command: "cd /home/free/src/opensac/x & ls" }),
    "bash: cd /home/free/src/opensac/x & ls",
  );
});

test("toolCallLabel flattens a multi-line command onto one line", () => {
  assertEquals(
    toolCallLabel("bash", { command: "cd src\nnpm test" }),
    "bash: cd src; npm test",
  );
  assertEquals(
    toolCallLabel("bash", { command: "cd src\r\nnpm test" }),
    "bash: cd src; npm test",
  );
});

test("toolCallLabel shows the path and pattern of file tools", () => {
  assertEquals(
    toolCallLabel("read", { path: "src/main.ts" }),
    "read: src/main.ts",
  );
  assertEquals(
    toolCallLabel("write", { file_path: "/tmp/a.txt" }),
    "write: /tmp/a.txt",
  );
  assertEquals(
    toolCallLabel("find", { path: "src", pattern: "**/*.ts" }),
    "find: src **/*.ts",
  );
  assertEquals(toolCallLabel("grep", { pattern: "TODO" }), "grep: TODO");
});

test("toolCallLabel emphasizes bash desc and dims the command", () => {
  const both = toolCallLabel("bash", {
    command: "npm test",
    desc: "Run the test suite",
  });
  assertEquals(stripANSI(both), "bash: Run the test suite — npm test");
  assertEquals(
    both.includes("\u001B[1mRun the test suite\u001B[22m"),
    true,
    both,
  );
  assertEquals(both.includes("\u001B[2m — npm test\u001B[22m"), true, both);
  assertEquals(
    stripANSI(toolCallLabel("bash", { desc: "Run the test suite" })),
    "bash: Run the test suite",
  );
});

test("toolCallLabel falls back to the bare tool name", () => {
  assertEquals(toolCallLabel("bash"), "bash");
  assertEquals(toolCallLabel("bash", { command: "   " }), "bash");
  assertEquals(toolCallLabel("bash", { timeoutMs: 1000 }), "bash");
  // Unknown tools keep their plain name instead of an invented argument.
  assertEquals(toolCallLabel("plan", { plan: {} }), "plan");
});

test("compact tool row keeps the whole line within the offered width", () => {
  const width = 50;
  let output = "";
  const stdout = {
    columns: width,
    rows: 40,
    write: (chunk: string) => {
      output += chunk;
      return true;
    },
    on: () => {},
    off: () => {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  const instance = render(
    React.createElement(CompactToolRow, {
      toolName: "bash",
      toolInput: {
        command: "npm test -- --watch=false — with a very long command",
      },
      status: "running",
      intent: "running tests — with punctuation",
      elapsedMs: 12_000,
      diffStats: { additions: 3, deletions: 2, files: 1 },
      width,
    }),
    { stdout },
  );
  instance.unmount();
  const line = stripANSI(
    output.split("\n").find((entry) => entry.trim() !== "") ?? "",
  );
  const cells = displayWidth(line, true);
  assertEquals(
    cells <= width,
    true,
    `tool row is ${cells} cells wide: ${line}`,
  );
});
