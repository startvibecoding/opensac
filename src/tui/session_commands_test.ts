import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import { Translator } from "./i18n.ts";
import {
  formatSessionEntry,
  renderSessionList,
  sessionExecutionBadge,
  sessionExecutionNotice,
} from "./session_commands.ts";
import { type TUISessionListEntry } from "./service.ts";
import { test } from "#testing";

function entry(
  overrides: Partial<TUISessionListEntry> = {},
): TUISessionListEntry {
  return {
    sessionId: "s1",
    workDir: "/project",
    modTime: new Date("2026-12-15T00:00:00.000Z"),
    messageCount: 2,
    preview: "preview text",
    ...overrides,
  };
}

test("session list rows prefer the title and render execution badges", () => {
  const tr = new Translator("en");
  const line = formatSessionEntry(
    entry({
      title: "Generated title",
      execution: { state: "external", running: true, busy: true, ownerPid: 42 },
    }),
    true,
    tr,
  );
  assertStringIncludes(line, "*");
  assertStringIncludes(line, "Generated title");
  assertStringIncludes(line, "▶ running elsewhere");
  const fallback = formatSessionEntry(
    entry({ preview: "fallback preview" }),
    false,
    tr,
  );
  assertStringIncludes(fallback, "fallback preview");
});

test("session list renders titles and execution state in both languages", () => {
  const entries = [
    entry({
      sessionId: "s1",
      title: "第一个会话",
      execution: { state: "local", running: true, busy: true, ownerPid: 0 },
    }),
    entry({ sessionId: "s2", preview: "second preview" }),
  ];
  const en = renderSessionList(
    entries,
    "s1",
    (n) => `Sessions (${n})`,
    "none",
    new Translator("en"),
  );
  assertStringIncludes(en, "第一个会话");
  assertStringIncludes(en, "▶ running");
  const zh = renderSessionList(
    entries,
    "s1",
    (n) => `会话（${n}）`,
    "无",
    new Translator("zh"),
  );
  assertStringIncludes(zh, "▶ 运行中");
  assertEquals(
    sessionExecutionBadge("external", new Translator("zh")),
    "▶ 他进程运行中",
  );
  assertStringIncludes(
    sessionExecutionNotice(
      { state: "external", running: true, busy: true, ownerPid: 99 },
      new Translator("en"),
    ),
    "99",
  );
  assert(
    sessionExecutionNotice(
      { state: "idle", running: false, busy: false, ownerPid: 0 },
      new Translator("en"),
    ) === "",
  );
});
