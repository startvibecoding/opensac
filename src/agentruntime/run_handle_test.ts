import { assertEquals, assert } from "../compat/assert.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { DecisionService } from "./decision.ts";
import { DECISION_TIMEOUT_REASON, RuntimeRun } from "./run_handle.ts";
import { loadDecisionRecords } from "./decision_events.ts";
import { SessionRunEventSink } from "./run_event.ts";
import type { ExecutionRuntime } from "./execution.ts";
import type { RunEvent } from "./run_event.ts";
import { test } from "#testing";

/** One run over a real durable sink in a temporary session directory. */
async function durableRun(
  sessionDir: string,
  decisionDeadlineMs: number,
): Promise<{ run: RuntimeRun; statuses: string[] }> {
  const statuses: string[] = [];
  const sink = new SessionRunEventSink(sessionDir);
  const run = new RuntimeRun({
    decisions: new DecisionService(),
    runId: "run-1",
    sessionId: "session-1",
    sessionDir,
    decisionDeadlineMs,
    // Only the event sink is exercised here; the rest of the ExecutionRuntime
    // contract is not reachable from a decision handle.
    execution: {
      recordEvent: (event: RunEvent) => {
        statuses.push(event.status);
        return sink.record(event);
      },
    } as unknown as ExecutionRuntime,
  });
  return { run, statuses };
}

test("RuntimeRun owns shared decision registration and terminalization", () => {
  const decisions = new DecisionService();
  const run = new RuntimeRun({
    decisions,
    runId: "run-1",
    sessionId: "session-1",
    sessionDir: "",
  });
  assertEquals(run.registerDecision("approval-1", "approval"), undefined);
  assertEquals(
    run.registerDecision("approval-1", "approval"),
    "decision already pending: approval-1",
  );
  run.resolveDecision("approval-1", "approval", "true");
  run.clearDecisions("completed");
  assertEquals(
    run
      .registerDecision("approval-1", "approval")
      ?.includes("already resolved"),
    true,
  );
});

test("a run without a deadline grants none and stays answerable", () => {
  const decisions = new DecisionService();
  const run = new RuntimeRun({
    decisions,
    runId: "run-1",
    sessionId: "session-1",
    decisionDeadlineMs: 0,
  });
  assertEquals(run.decisionDeadlineMs, 0);
  run.registerDecision("approval-1", "approval");
  assertEquals(run.deadlineFor("approval-1"), undefined);
});

test("a bounded run grants one stable deadline per decision", () => {
  const decisions = new DecisionService();
  const run = new RuntimeRun({
    decisions,
    runId: "run-1",
    sessionId: "session-1",
    decisionDeadlineMs: 5_000,
  });
  run.registerDecision("approval-1", "approval");
  const first = run.deadlineFor("approval-1");
  assert(first !== undefined);
  assert(first.getTime() > Date.now());
  // A duplicate registration is refused by the DecisionService, and the
  // deadline that was granted is never re-minted, so a countdown cannot jump.
  run.registerDecision("approval-1", "approval");
  assertEquals(run.deadlineFor("approval-1"), first);
});

test("an answered decision forgets its deadline", () => {
  const decisions = new DecisionService();
  const run = new RuntimeRun({
    decisions,
    runId: "run-1",
    sessionId: "session-1",
    decisionDeadlineMs: 5_000,
  });
  run.registerDecision("approval-1", "approval");
  assert(run.deadlineFor("approval-1") !== undefined);
  run.resolveDecision("approval-1", "approval", "allow-once");
  assertEquals(run.deadlineFor("approval-1"), undefined);
});

test("a timed-out decision is terminal, durably recorded, and unrepeatable", async () => {
  const sessionDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-run-decision-timeout-",
  });
  try {
    const { run, statuses } = await durableRun(sessionDir, 5_000);
    run.registerDecision("question-1", "question");
    assert(run.deadlineFor("question-1") !== undefined);
    assertEquals(
      run.timeoutDecision("question-1", "question", DECISION_TIMEOUT_REASON),
      true,
    );
    assertEquals(statuses, ["pending", "timed_out"]);
    // A second timeout is a no-op: the first outcome wins, exactly like an
    // answer racing a human.
    assertEquals(
      run.timeoutDecision("question-1", "question", DECISION_TIMEOUT_REASON),
      false,
    );
    assertEquals(statuses, ["pending", "timed_out"]);
    // The decision left the pending set, so a late human answer loses.
    assertEquals(
      run.decisions?.pending().some((request) => request.id === "question-1"),
      false,
    );
    // Clearing the run afterwards records nothing new.
    run.clearDecisions("completed");
    assertEquals(statuses, ["pending", "timed_out"]);
    const records = loadDecisionRecords(sessionDir, "session-1");
    assertEquals(records.length, 2);
    assertEquals(records[1].status, "timed_out");
    assertEquals(
      (records[1].payload as Record<string, unknown>).reason,
      DECISION_TIMEOUT_REASON,
    );
  } finally {
    await nodeRuntime.remove(sessionDir, { recursive: true });
  }
});

test("the durable ledger carries the deadline a front end counts down", async () => {
  const sessionDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-run-decision-ledger-",
  });
  try {
    const { run } = await durableRun(sessionDir, 5_000);
    run.registerDecision("approval-1", "approval");
    const records = loadDecisionRecords(sessionDir, "session-1");
    assertEquals(records.length, 1);
    assertEquals(records[0].status, "pending");
    assert(records[0].expiresAt instanceof Date);
    assert(records[0].expiresAt!.getTime() > Date.now());
  } finally {
    await nodeRuntime.remove(sessionDir, { recursive: true });
  }
});

test("a run with no deadline persists none, so replay never expires it", async () => {
  const sessionDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-run-decision-none-",
  });
  try {
    const { run } = await durableRun(sessionDir, 0);
    run.registerDecision("approval-1", "approval");
    const records = loadDecisionRecords(sessionDir, "session-1");
    assertEquals(records.length, 1);
    assertEquals(records[0].expiresAt, undefined);
  } finally {
    await nodeRuntime.remove(sessionDir, { recursive: true });
  }
});
