// Tests for the adaptive compression subsystem (planner, scenario templates,
// bounded reader, and split-summary fallback), mirroring mothx's newer
// compression tests.

import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import {
  type Message,
  type Model,
  createAssistantMessage,
  createSystemInjectedUserMessage,
  createToolResultMessage,
  createUserMessage,
} from "../provider/types.ts";
import {
  CompactionReader,
  CompactionReadingBudgetError,
  completeBoundaries,
  compactWithOptions,
  defaultCompactionSettings,
  detectScenario,
  estimateTextTokens,
  normalizeCompactionSettings,
  planCompaction,
  recentBudget,
  scenarioTemplate,
} from "./mod.ts";
import { test } from "#testing";

function model(contextWindow: number): Model {
  return {
    id: "test-model",
    name: "test-model",
    provider: "mock",
    reasoning: false,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 0,
  };
}

function toolCallAssistant(id: string) {
  return createAssistantMessage([
    { type: "toolCall", toolCall: { id, name: "read", arguments: {} } },
  ]);
}

test("normalizeCompactionSettings fills threshold/target ratio defaults", () => {
  const defaults = defaultCompactionSettings();
  assertEquals(defaults.threshold, 0.65);
  assertEquals(defaults.targetRatio, 0.35);
  assertEquals(defaults.template, "auto");

  const normalized = normalizeCompactionSettings({
    enabled: true,
    reserveTokens: 0,
    keepRecentTokens: 0,
  });
  assertEquals(normalized.reserveTokens, 16384);
  assertEquals(normalized.threshold, 0.65);
  assertEquals(normalized.targetRatio, 0.35);

  const capped = normalizeCompactionSettings({
    enabled: true,
    reserveTokens: 100,
    keepRecentTokens: 0,
    threshold: 0.3,
    targetRatio: 0.9,
  });
  assertEquals(capped.targetRatio, 0.15);

  assertEquals(recentBudget(defaults, model(200000)), 40000);
  assertEquals(recentBudget(defaults, null), 20000);
  assertEquals(
    recentBudget({ ...defaults, keepRecentTokens: 123 }, model(200000)),
    123,
  );
});

test("completeBoundaries never splits a tool-call group", () => {
  const messages: Message[] = [
    createUserMessage("run"),
    toolCallAssistant("call-1"),
    createToolResultMessage("call-1", "read", "result", false),
    createAssistantMessage([{ type: "text", text: "done" }]),
  ];
  assertEquals(completeBoundaries(messages), [true, true, false, true]);
});

test("planCompaction keeps the current user message pinned across tool groups", () => {
  const settings = {
    ...defaultCompactionSettings(),
    reserveTokens: 128,
    keepRecentTokens: 1,
  };
  const messages: Message[] = [
    createUserMessage("review these edits exactly"),
    toolCallAssistant("first"),
    createToolResultMessage("first", "read", " value".repeat(7000), false),
    toolCallAssistant("latest"),
    createToolResultMessage("latest", "read", "recent", false),
  ];
  const plan = planCompaction(messages, model(10000), settings, "", 0, false);
  assertEquals(plan, { firstKept: 3, pinnedUser: 0 });

  const recovery = planCompaction(
    messages,
    model(10000),
    settings,
    "",
    0,
    true,
  );
  assertEquals(recovery, { firstKept: 3, pinnedUser: 0 });

  const noUser = planCompaction(
    [createAssistantMessage([{ type: "text", text: "hi" }])],
    model(10000),
    settings,
    "",
    0,
    false,
  );
  assertEquals(noUser, null);
});

test("planCompaction respects targetRatio and previous-summary boundary", () => {
  const settings = {
    ...defaultCompactionSettings(),
    reserveTokens: 128,
    keepRecentTokens: 0,
    threshold: 0.65,
    targetRatio: 0.35,
  };
  const previous = "## Goal\nprior";
  const messages: Message[] = [
    createSystemInjectedUserMessage(previous),
    createUserMessage("old 1"),
    createAssistantMessage([{ type: "text", text: "a1" }]),
    createUserMessage("old 2"),
    createAssistantMessage([{ type: "text", text: "a2" }]),
    createUserMessage("current"),
    createAssistantMessage([{ type: "text", text: "answer" }]),
  ];
  const plan = planCompaction(
    messages,
    model(100000),
    settings,
    previous,
    0,
    false,
  );
  assert(plan !== null);
  assert(plan.firstKept > 1, "must not re-summarize the previous checkpoint");
  assertEquals(plan.pinnedUser, -1);
});

test("scenario templates follow explicit names and message intent", () => {
  assertEquals(
    scenarioTemplate("code", []).instruction.includes(
      "structured coding checkpoint",
    ),
    true,
  );
  assertEquals(
    detectScenario([createUserMessage("please review this PR")]),
    "review",
  );
  assertEquals(detectScenario([createUserMessage("排查这个报错")]), "debug");
  assertEquals(
    detectScenario([
      createUserMessage("fix code"),
      createToolResultMessage("c", "read", "x", false),
    ]),
    "code",
  );
  assertEquals(detectScenario([createUserMessage("hello")]), "conversation");
  const review = scenarioTemplate("auto", [createUserMessage("please review")]);
  assertEquals(review.name, "review");
  assert(review.instruction.includes("severity"));
  assertEquals(review.updateInstruction.includes("severity"), true);
});

test("CompactionReader pages, searches, and enforces UTF-8 boundaries", () => {
  const body = "请保留已有决定。".repeat(800) + "终点";
  const reader = new CompactionReader([
    createSystemInjectedUserMessage("prior checkpoint"),
    createUserMessage(body),
    createToolResultMessage("call", "read", "终点", false),
  ]);
  const overview = reader.overview(512);
  assert(overview.includes("prior checkpoint"));
  assert(reader.pending() !== "");

  const hits = reader.search(undefined, "终点", ["toolResult"], 1, 256);
  assert(hits.includes("[3]"), hits);

  assertThrows(
    () => reader.read(undefined, 2, 2, 1, "full", 256),
    /invalid byte offset/,
  );
  const pending = reader.pending();
  reader.read(undefined, 2, 2, body.length - 6, "full", 256);
  assertEquals(reader.pending(), pending);

  let guard = 0;
  while (reader.pending() !== "" && guard < 1000) {
    guard++;
    const offset = reader.entries[1].shown;
    const page = reader.read(undefined, 2, 2, offset, "full", 256);
    const next = reader.entries[1].shown;
    assert(next > offset);
    assert(estimateTextTokens(page) <= 256);
  }
  assertEquals(reader.pending(), "");

  const controller = new AbortController();
  controller.abort(new DOMException("cancel", "AbortError"));
  assertThrows(
    () => reader.read(controller.signal, 1, 3, 0, "compact", 256),
    /cancel/,
  );
});

test("compactWithOptions falls back to split summaries on reading budget", async () => {
  const messages: Message[] = [
    createUserMessage(" first".repeat(400)),
    createUserMessage(" second".repeat(400)),
    createUserMessage("keep"),
  ];
  let calls = 0;
  const result = await compactWithOptions(
    undefined,
    messages,
    // The custom summarize callback owns the provider request in this test.
    undefined as never,
    model(8192),
    "",
    null,
    { enabled: true, reserveTokens: 128, keepRecentTokens: 0 },
    "",
    {
      plan: { firstKept: 2, pinnedUser: -1 },
      summarize: async (_signal, batch) => {
        calls++;
        if (calls === 1) {
          throw new CompactionReadingBudgetError();
        }
        if (calls === 2) {
          return "previous";
        }
        assertEquals(batch[0].content, "previous");
        assertEquals(batch[1].content, messages[1].content);
        return "combined";
      },
    },
  );
  assertEquals(calls, 3);
  assertEquals(result.summary, "combined");
  assertEquals(result.firstKeptIndex, 2);
});
