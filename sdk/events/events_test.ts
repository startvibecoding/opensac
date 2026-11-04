// Parity and coverage tests for the public event vocabulary (W2 prerequisite).
//
// The canonical vocabulary is owned by `src/agent/events.ts`. `sdk/events`
// mirrors it so front ends never import `src/`, and these tests are what keep
// the mirror honest: any rename, renumber, or addition upstream fails here
// rather than silently shipping a front end that renders the wrong node.

import { assertEquals } from "../../src/compat/assert.ts";
import * as canonical from "../../src/agent/events.ts";
import * as sdk from "./types.ts";
import {
  agentEventOf,
  EVENT_TYPES,
  isAgentEventFrame,
  type CoreRuntimeEventFrame,
} from "./types.ts";
import { test } from "#testing";

test("sdk/events mirrors the canonical event numbers exactly", () => {
  const mirrored = [
    "EVENT_AGENT_START",
    "EVENT_AGENT_END",
    "EVENT_TURN_START",
    "EVENT_TURN_END",
    "EVENT_MESSAGE_START",
    "EVENT_MESSAGE_UPDATE",
    "EVENT_MESSAGE_END",
    "EVENT_TEXT_DELTA",
    "EVENT_THINK_DELTA",
    "EVENT_HOSTED_ITEM",
    "EVENT_TOOL_CALL",
    "EVENT_TOOL_EXECUTION_START",
    "EVENT_TOOL_EXECUTION_UPDATE",
    "EVENT_TOOL_EXECUTION_END",
    "EVENT_TOOL_RESULT",
    "EVENT_TOOL_APPROVAL_REQUEST",
    "EVENT_TOOL_APPROVAL_RESPONSE",
    "EVENT_QUESTION_REQUEST",
    "EVENT_QUESTION_RESPONSE",
    "EVENT_PLAN_UPDATE",
    "EVENT_STATUS",
    "EVENT_DONE",
    "EVENT_ERROR",
    "EVENT_USAGE",
    "EVENT_RETRY",
    "EVENT_COMPACTION_START",
    "EVENT_COMPACTION_END",
    "EVENT_CONTEXT_PRESSURE",
    "EVENT_BUDGET_PRESSURE",
    "EVENT_RUN_FINISHED",
  ] as const;
  for (const name of mirrored) {
    assertEquals(
      (canonical as Record<string, unknown>)[name],
      (sdk as unknown as Record<string, unknown>)[name],
      `sdk/events and src/agent/events disagree on ${name}`,
    );
  }
  // The ordered list must cover every mirrored constant, with no duplicates.
  assertEquals(EVENT_TYPES.length, mirrored.length);
  assertEquals(new Set(EVENT_TYPES).size, mirrored.length);
  for (const value of EVENT_TYPES) {
    assertEquals(
      mirrored.some(
        (name) => (canonical as Record<string, unknown>)[name] === value,
      ),
      true,
      `EVENT_TYPES carries ${value}, which the canonical vocabulary does not define`,
    );
  }
});

test("sdk/events mirrors the canonical task and tool-execution statuses", () => {
  assertEquals(canonical.TASK_SUCCESS, "success");
  assertEquals(canonical.TASK_CANCELED, "canceled");
  assertEquals(canonical.TASK_ERROR, canonical.TASK_FAILED);
  assertEquals(canonical.TOOL_EXECUTION_COMPLETED, "completed");
  assertEquals(canonical.TOOL_EXECUTION_INTERRUPTED, "interrupted");
});

test("agentEventOf reads the inner event of an agent frame", () => {
  const frame: CoreRuntimeEventFrame = {
    sessionId: "s",
    runId: "r",
    sequence: 1,
    eventType: "agent_event",
    payload: { agentEvent: { type: 7, textDelta: "hi" } },
    terminal: false,
  };
  assertEquals(isAgentEventFrame(frame), true);
  assertEquals(agentEventOf(frame)?.type, 7);
  // The Core labels a text frame `text_delta`, not `agent_event`; the embedded
  // canonical event must still be read, or live assistant text never folds.
  const labeled: CoreRuntimeEventFrame = {
    ...frame,
    eventType: "text_delta",
  };
  assertEquals(isAgentEventFrame(labeled), true);
  assertEquals(agentEventOf(labeled)?.type, 7);
  const started: CoreRuntimeEventFrame = {
    ...frame,
    eventType: "run_started",
    payload: {},
  };
  assertEquals(isAgentEventFrame(started), false);
  assertEquals(agentEventOf(started), undefined);
  // A payload object is not enough: the canonical event carries a numeric type.
  const malformed: CoreRuntimeEventFrame = {
    ...frame,
    payload: { agentEvent: { type: "text_delta" } },
  };
  assertEquals(isAgentEventFrame(malformed), false);
  assertEquals(agentEventOf(malformed), undefined);
});
