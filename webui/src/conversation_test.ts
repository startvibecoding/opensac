// Tests for the conversation screen's pure half (W2).
//
// Row folding and the store are transport-free, so these run without a browser.
// The load-bearing property is that a replayed history and a live stream fold to
// the same rows: the screen must not render a resumed session differently from a
// running one.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { test } from "#testing";
import {
  EVENT_QUESTION_REQUEST,
  EVENT_RUN_FINISHED,
  EVENT_TEXT_DELTA,
  EVENT_TOOL_APPROVAL_REQUEST,
  EVENT_TOOL_APPROVAL_RESPONSE,
  EVENT_THINK_DELTA,
  EVENT_TOOL_CALL,
  EVENT_TOOL_EXECUTION_END,
  EVENT_TOOL_EXECUTION_START,
  EVENT_TOOL_RESULT,
  TASK_SUCCESS,
  type CoreRuntimeEventFrame,
} from "../../sdk/events/mod.ts";
import {
  emptyTranscript,
  foldFrame,
  foldFrames,
  withLiveDecision,
  withoutDecision,
  withUserTurn,
} from "./transcript.ts";
import { ConversationStore, type ConversationTransport } from "./store.ts";
import type { DurableTurn } from "./transcript.ts";
import type {
  CoreDecision,
  CoreDecisionRequest,
  CorePreparedInput,
} from "./core-client.ts";

let sequence = 0;

function frame(
  runId: string,
  agentEvent: Record<string, unknown>,
  terminal = false,
): CoreRuntimeEventFrame {
  sequence += 1;
  return {
    sessionId: "s",
    runId,
    sequence,
    eventType: terminal ? "run_finished" : "agent_event",
    payload: terminal ? { status: TASK_SUCCESS } : { agentEvent },
    terminal,
  };
}

function textFrame(runId: string, text: string): CoreRuntimeEventFrame {
  return frame(runId, { type: EVENT_TEXT_DELTA, textDelta: text });
}

test("text deltas fold into one streaming row", () => {
  const transcript = foldFrames("run-1", [
    textFrame("run-1", "Hello"),
    textFrame("run-1", ", world"),
  ]);
  assertEquals(transcript.rows.length, 1);
  assertEquals(transcript.rows[0].kind, "assistant_text");
  assertEquals(transcript.rows[0].text, "Hello, world");
  // Replayed history is never streaming.
  assertEquals(transcript.rows[0].streaming, false);
});

test("a live stream keeps the last row streaming until it ends", () => {
  let transcript = emptyTranscript("run-1");
  transcript = foldFrame(transcript, textFrame("run-1", "Hel"));
  assertEquals(transcript.rows[0].streaming, true);
  transcript = foldFrame(
    transcript,
    frame("run-1", { type: EVENT_RUN_FINISHED }),
  );
  assertEquals(transcript.finished, true);
  assertEquals(transcript.rows.at(-1)?.kind, "terminal");
});

test("reasoning and text stay separate rows", () => {
  const transcript = foldFrames("run-1", [
    frame("run-1", { type: EVENT_THINK_DELTA, thinkDelta: "thinking" }),
    textFrame("run-1", "answer"),
  ]);
  assertEquals(
    transcript.rows.map((row) => row.kind),
    ["reasoning", "assistant_text"],
  );
});

test("tool lifecycle events fold into one tool row", () => {
  const transcript = foldFrames("run-1", [
    frame("run-1", {
      type: EVENT_TOOL_CALL,
      toolCallId: "call-1",
      toolName: "bash",
      toolArgs: { command: "ls" },
    }),
    frame("run-1", {
      type: EVENT_TOOL_EXECUTION_START,
      toolCallId: "call-1",
      toolName: "bash",
    }),
    frame("run-1", {
      type: EVENT_TOOL_EXECUTION_END,
      toolCallId: "call-1",
      toolName: "bash",
      toolExecutionState: "completed",
    }),
    frame("run-1", {
      type: EVENT_TOOL_RESULT,
      toolCallId: "call-1",
      toolName: "bash",
      toolResult: "file.txt",
    }),
  ]);
  assertEquals(transcript.rows.length, 1);
  const row = transcript.rows[0];
  assertEquals(row.kind, "tool_call");
  assertEquals(row.toolName, "bash");
  assertEquals(row.toolArgs, { command: "ls" });
  assertEquals(row.text, "file.txt");
  assertEquals(row.streaming, false);
  assertEquals(row.failed, false);
});

test("structured tool metadata (diff and images) survives folding", () => {
  const transcript = foldFrames("run-1", [
    frame("run-1", {
      type: EVENT_TOOL_CALL,
      toolCallId: "call-1",
      toolName: "edit",
      toolArgs: { path: "src/a.ts" },
    }),
    frame("run-1", {
      type: EVENT_TOOL_RESULT,
      toolCallId: "call-1",
      toolName: "edit",
      toolResult: "edited",
      toolDiff: {
        path: "src/a.ts",
        added: 1,
        deleted: 1,
        unified: "@@\n-old\n+new",
        oldText: "old\n",
        newText: "new\n",
      },
      toolImages: [{ mimeType: "image/png", data: "AA==" }],
    }),
  ]);
  const row = transcript.rows[0];
  assertEquals(
    (row?.detail?.["diff"] as Record<string, unknown>)["path"],
    "src/a.ts",
  );
  assertEquals(row?.detail?.["images"], [
    { mimeType: "image/png", data: "AA==" },
  ]);
});

test("a failed tool execution marks its row", () => {
  const transcript = foldFrames("run-1", [
    frame("run-1", {
      type: EVENT_TOOL_CALL,
      toolCallId: "call-1",
      toolName: "bash",
      toolArgs: {},
    }),
    frame("run-1", {
      type: EVENT_TOOL_EXECUTION_END,
      toolCallId: "call-1",
      toolName: "bash",
      toolExecutionState: "failed",
    }),
  ]);
  assertEquals(transcript.rows[0].failed, true);
});

test("frames from another run or a stale sequence are ignored", () => {
  let transcript = foldFrames("run-1", [textFrame("run-1", "a")]);
  const before = transcript.rows.length;
  transcript = foldFrame(transcript, textFrame("run-2", "other"));
  assertEquals(transcript.rows.length, before);
  transcript = foldFrame(transcript, {
    ...textFrame("run-1", "stale"),
    sequence: 1,
  });
  assertEquals(transcript.rows.length, before);
});

test("folding never mutates an earlier snapshot's rows", () => {
  // The live path: a streaming row keeps receiving deltas.
  let transcript = foldFrame(
    emptyTranscript("run-1"),
    textFrame("run-1", "one"),
  );
  const snapshot = transcript;
  transcript = foldFrame(transcript, textFrame("run-1", "-two"));
  assertEquals(transcript.rows[0].text, "one-two");
  assertEquals(
    snapshot.rows[0].text,
    "one",
    "the previous snapshot must stay intact for React",
  );
});

test("a user turn is echoed as its own row", () => {
  const transcript = withUserTurn(emptyTranscript("run-1"), "hi", "user-1");
  assertEquals(transcript.rows[0].role, "user");
  assertEquals(transcript.rows[0].text, "hi");
});

/** A transport that records calls and can deliver frames on demand. */
class FakeTransport implements ConversationTransport {
  clientId = "webui-test";
  created: string[] = [];
  prompts: Array<{
    sessionId: string;
    text: string;
    preparedInputs?: CorePreparedInput[];
  }> = [];
  cancelled: string[] = [];
  replayed: string[] = [];
  passwords: string[] = [];
  /** When set, every call is refused as an authenticated Core would. */
  refuseWith = "";
  /** Every answer this transport was asked to deliver over a socket. */
  responded: Array<{ id: string | number; result: unknown }> = [];
  /** Every file the store asked the Core to materialize. */
  preparedInputs: Array<{
    sessionId: string;
    name: string;
    mediaType: string;
    contentBase64: string;
  }> = [];
  /** The sessions this transport was asked to bind, in order. */
  opened: string[] = [];
  /** The durable conversation projected for a resumed session. */
  durable: DurableTurn[] = [];
  runId = "run-real";
  listener: ((frame: CoreRuntimeEventFrame) => void) | undefined;
  closed = false;

  async createSession(workDir: string): Promise<string> {
    this.#refuse();
    this.created.push(workDir);
    return "session-1";
  }

  async openSession(sessionId: string): Promise<void> {
    this.#refuse();
    this.opened.push(sessionId);
  }

  async transcript(): Promise<DurableTurn[]> {
    return this.durable;
  }

  async prepareInput(input: {
    sessionId: string;
    name: string;
    mediaType: string;
    contentBase64: string;
  }): Promise<CorePreparedInput> {
    this.#refuse();
    this.preparedInputs.push(input);
    return {
      resourceId: `resource-${this.preparedInputs.length}`,
      kind: input.mediaType.startsWith("image/") ? "image" : "file",
      relativePath: `inputs/${input.name}`,
      filename: input.name,
      mediaType: input.mediaType,
      bytes: input.contentBase64.length,
    };
  }

  async prompt(
    sessionId: string,
    text: string,
    prepared?: CorePreparedInput[],
  ): Promise<{ runId: string }> {
    this.#refuse();
    this.prompts.push({ sessionId, text, preparedInputs: prepared });
    return { runId: this.runId };
  }

  setPassword(password: string): void {
    this.passwords.push(password);
  }

  /** Refuses a call the way an authenticated Core refuses an anonymous one. */
  #refuse(): void {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
  }

  async cancelRun(sessionId: string, runId: string): Promise<void> {
    this.cancelled.push(`${sessionId}:${runId}`);
  }

  async replay(
    sessionId: string,
    runId: string,
  ): Promise<CoreRuntimeEventFrame[]> {
    this.replayed.push(`${sessionId}:${runId}`);
    return [];
  }

  async subscribeRunEvents(
    sessionId: string,
    runId: string,
    listener: (frame: CoreRuntimeEventFrame) => void,
  ): Promise<{ close(): void }> {
    this.listener = listener;
    return {
      close: () => {
        this.closed = true;
      },
    };
  }

  async listDecisions(): Promise<
    Array<{
      requestId: string;
      kind: "approval" | "question";
      runId: string;
      sessionId: string;
      payload: Record<string, unknown>;
    }>
  > {
    return [];
  }

  respondDecision(request: CoreDecisionRequest, result: unknown): boolean {
    this.responded.push({ id: request.id, result });
    return true;
  }

  async resolveApproval(
    _sessionId: string,
    _requestId: string,
    _approved: boolean,
  ): Promise<void> {}

  async resolveQuestion(
    _sessionId: string,
    _requestId: string,
    _answer: string,
  ): Promise<void> {}

  onDecisionRequest(
    _listener: (request: CoreDecisionRequest) => void,
  ): () => void {
    return () => {};
  }
}

test("the store opens a session, sends, and folds the live stream", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  assertEquals(transport.created, ["/work"]);
  assertEquals(store.getState().sessionId, "session-1");

  await store.send("hello");
  assertEquals(transport.prompts.length, 1);
  assertEquals(store.getState().phase, "running");
  assertEquals(store.getState().runId, "run-real");
  // The user's turn is echoed immediately, before any event arrives.
  assertEquals(store.getState().transcript.rows[0].role, "user");

  transport.listener?.(textFrame("run-real", "Hi"));
  assertEquals(store.getState().transcript.rows.at(-1)?.text, "Hi");

  transport.listener?.(frame("run-real", { type: EVENT_RUN_FINISHED }, true));
  assertEquals(store.getState().phase, "finished");
  assertEquals(transport.closed, true);
});

test("a staged file travels with the next prompt and clears on acceptance", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  // Attaching before the conversation is open materializes through the same
  // Core-owned input door: the store opens the session first.
  await store.attach({
    name: "diagram.png",
    mediaType: "image/png",
    contentBase64: "aGVsbG8=",
  });
  assertEquals(transport.created, ["/work"]);
  assertEquals(transport.preparedInputs.length, 1);
  assertEquals(
    transport.preparedInputs[0]?.sessionId,
    store.getState().sessionId,
  );
  assertEquals(store.getState().attachments.length, 1);

  await store.send("what is this?");
  assertEquals(transport.prompts.length, 1);
  assertEquals(transport.prompts[0]?.preparedInputs?.length, 1);
  assertEquals(
    transport.prompts[0]?.preparedInputs?.[0]?.filename,
    "diagram.png",
  );
  // The Core accepted the prompt, so the staged resource is no longer pending.
  assertEquals(store.getState().attachments, []);
});

test("removing a staged file keeps it out of the prompt", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.attach({
    name: "notes.txt",
    mediaType: "text/plain",
    contentBase64: "bm90ZXM=",
  });
  const resourceId = store.getState().attachments[0]?.resourceId;
  assert(resourceId !== undefined);
  store.removeAttachment(resourceId);
  assertEquals(store.getState().attachments, []);

  await store.send("no file");
  assertEquals(transport.prompts[0]?.preparedInputs?.length ?? 0, 0);
});

test("a prompt sent while running is queued and drained after the run", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("first");
  await store.send("second");
  assertEquals(transport.prompts.length, 1, "the second prompt must queue");
  assertEquals(store.getState().queue, ["second"]);

  transport.listener?.(frame("run-real", { type: EVENT_RUN_FINISHED }, true));
  // The queue drains on the next microtask.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(transport.prompts.length, 2);
  assertEquals(store.getState().queue, []);
});

test("a refused session asks for a password instead of failing", async () => {
  const transport = new FakeTransport();
  transport.refuseWith = "401";
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  assertEquals(store.getState().needsPassword, true);
  // A prompt is not a failure: no error row, and the conversation stays idle.
  assertEquals(store.getState().error, "");
  assertEquals(store.getState().phase, "idle");
  assertEquals(store.getState().sessionId, "");
});

test("signing in hands the password to the transport and opens the session", async () => {
  const transport = new FakeTransport();
  transport.refuseWith = "401";
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  assertEquals(store.getState().needsPassword, true);

  // The right password clears the refusal; the store keeps no copy of it.
  transport.refuseWith = "";
  await store.signIn("correct horse");
  assertEquals(transport.passwords, ["correct horse"]);
  assertEquals(store.getState().needsPassword, false);
  assertEquals(store.getState().sessionId, "session-1");

  // A wrong password is another 401: the prompt stays and the session is not
  // silently half-open.
  const second = new ConversationStore({ transport, workDir: "/work" });
  transport.refuseWith = "401";
  await second.signIn("wrong");
  assertEquals(second.getState().needsPassword, true);
  assertEquals(second.getState().sessionId, "");
});

test("a refused prompt asks for a password rather than ending the run", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  // The Core accepted the session but refuses the prompt: the credentials the
  // page holds are stale, so the composer becomes a prompt again.
  transport.refuseWith = "403";
  await store.send("hello");
  assertEquals(store.getState().needsPassword, true);
  assertEquals(store.getState().phase, "idle");
  assertEquals(store.getState().error, "");
});

test("the store notifies subscribers on every change", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  await store.open();
  assert(notifications > 0, "opening a session must notify");
  unsubscribe();
  const seen = notifications;
  store.setDraft("x");
  assertEquals(notifications, seen, "an unsubscribed listener must not fire");
});

test("cancelling targets the active run", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  await store.cancel();
  assertEquals(transport.cancelled, ["session-1:run-real"]);
});

test("history is replayed into the transcript", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.loadRun("run-old");
  assertEquals(transport.replayed, ["session-1:run-old"]);
  assertEquals(store.getState().runId, "run-old");
});

// ─── W3: the interception half ───────────────────────────────────────────────

function decisionFrame(
  runId: string,
  agentEvent: Record<string, unknown>,
): CoreRuntimeEventFrame {
  return frame(runId, agentEvent);
}

test("a replayed approval request restores the pending decision", () => {
  const transcript = foldFrames("run-1", [
    decisionFrame("run-1", {
      type: EVENT_TOOL_APPROVAL_REQUEST,
      approvalId: "approval-1",
      approvalTool: "bash",
      approvalArgs: { command: "echo hi" },
    }),
  ]);
  assertEquals(transcript.pending.length, 1);
  const decision = transcript.pending[0];
  assertEquals(decision.kind, "approval");
  assertEquals(decision.requestId, "approval-1");
  assertEquals(decision.toolName, "bash");
  assertEquals(decision.toolArgs, { command: "echo hi" });
  assertEquals(transcript.rows.at(-1)?.kind, "approval_request");
});

test("a resolved decision is not revived by replay", () => {
  const transcript = foldFrames("run-1", [
    decisionFrame("run-1", {
      type: EVENT_TOOL_APPROVAL_REQUEST,
      approvalId: "approval-1",
      approvalTool: "bash",
    }),
    decisionFrame("run-1", {
      type: EVENT_TOOL_APPROVAL_RESPONSE,
      approvalId: "approval-1",
    }),
  ]);
  assertEquals(transcript.pending, []);
  assertEquals(transcript.rows.at(-1)?.detail?.resolved, true);
});

test("a live reverse request and its replayed event are one decision", () => {
  const replayed = foldFrames("run-1", [
    decisionFrame("run-1", {
      type: EVENT_TOOL_APPROVAL_REQUEST,
      approvalId: "approval-1",
      approvalTool: "bash",
    }),
  ]);
  const live = withLiveDecision(replayed, {
    requestId: "approval-1",
    kind: "approval",
    toolName: "bash",
    live: true,
  });
  // The same decision must not appear twice, live or replayed.
  assertEquals(live.pending.length, 1);
  assertEquals(
    live.rows.filter((row) => row.kind === "approval_request").length,
    1,
  );
  // Answering it removes it from both views.
  const answered = withoutDecision(live, "approval-1");
  assertEquals(answered.pending, []);
  assertEquals(answered.rows.at(-1)?.detail?.resolved, true);
});

test("a question decision carries its options", () => {
  const transcript = foldFrames("run-1", [
    decisionFrame("run-1", {
      type: EVENT_QUESTION_REQUEST,
      questionId: "question-1",
      questionText: "which one?",
      questionOptions: ["first", "second"],
      questionContext: "pick carefully",
    }),
  ]);
  const decision = transcript.pending[0];
  assertEquals(decision.kind, "question");
  assertEquals(decision.question, "which one?");
  assertEquals(decision.options, ["first", "second"]);
  assertEquals(decision.context, "pick carefully");
});

test("resuming a session reprints its durable conversation", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  transport.listener?.(frame("run-real", { type: EVENT_RUN_FINISHED }, true));

  // Switching to a used session binds it through the Core and folds its
  // persisted branch through the ordinary row model.
  transport.durable = [
    { role: "user", text: "earlier question" },
    { role: "assistant", text: "earlier answer" },
  ];
  await store.resume("session-old");
  assertEquals(transport.opened, ["session-old"]);
  assertEquals(store.getState().sessionId, "session-old");
  assertEquals(
    store
      .getState()
      .transcript.rows.map((row) => [row.role, row.kind, row.text]),
    [
      ["user", "user_text", "earlier question"],
      ["assistant", "assistant_text", "earlier answer"],
    ],
  );
  // The previous session's run is no longer this tab's business.
  assertEquals(store.getState().runId, "");
  assertEquals(store.getState().phase, "finished");
  assertEquals(transport.closed, true);
});

test("a resumed session sends its next prompt as a new run", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.resume("session-old");
  transport.durable = [{ role: "user", text: "earlier question" }];
  await store.resume("session-old");
  await store.send("next");
  assertEquals(
    transport.prompts.map((prompt) => [prompt.sessionId, prompt.text]),
    [["session-old", "next"]],
  );
  // History is kept: the new turn lands under the durable one.
  assertEquals(
    store.getState().transcript.rows.map((row) => row.text),
    ["earlier question", "next"],
  );
});

test("starting a new conversation in another workspace passes it to the Core", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/old" });
  await store.open();
  transport.created.length = 0;
  await store.startNew("/new");
  assertEquals(transport.created, ["/new"]);
  assertEquals(store.getState().workDir, "/new");
});

test("starting a new conversation releases the previous one", async () => {
  const transport = new FakeTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("first");
  transport.listener?.(textFrame("run-real", "answer"));
  await store.startNew();
  // The Core mints a fresh identity for the new conversation…
  assertEquals(transport.created, ["/work", "/work"]);
  // …and nothing of the previous one survives: no transcript, no queue, no
  // pending decision, and the old run's subscription is closed.
  assertEquals(store.getState().transcript.rows, []);
  assertEquals(store.getState().runId, "");
  assertEquals(store.getState().phase, "idle");
  assertEquals(transport.closed, true);
  await store.send("second");
  assertEquals(
    transport.prompts.map((prompt) => [prompt.sessionId, prompt.text]),
    [
      ["session-1", "first"],
      ["session-1", "second"],
    ],
  );
});

test("a session whose history cannot be read still accepts prompts", async () => {
  class BrokenHistoryTransport extends FakeTransport {
    override async transcript(): Promise<DurableTurn[]> {
      throw new Error("history unavailable");
    }
  }
  const broken = new ConversationStore({
    transport: new BrokenHistoryTransport(),
    workDir: "/work",
  });
  await broken.resume("session-old");
  assertEquals(broken.getState().sessionId, "session-old");
  assertEquals(broken.getState().transcript.rows, []);
  assertEquals(broken.getState().error, "");
});

test("the store answers a live approval over the socket that asked", async () => {
  const transport = new DecisionTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  // The Core issues the reverse request while the run is parked.
  transport.request({
    id: 7,
    method: "approval.request",
    params: {
      requestId: "approval-1",
      kind: "approval",
      runId: "run-real",
      sessionId: "session-1",
      payload: { approvalTool: "bash", approvalArgs: { command: "echo hi" } },
    },
  });
  const state = store.getState();
  assertEquals(state.decisions.length, 1);
  assertEquals(state.decisions[0].toolName, "bash");

  await store.answerApproval("approval-1", true);
  assertEquals(
    transport.responded,
    [{ id: 7, result: { approved: true } }],
    "the answer belongs on the socket that asked",
  );
  assertEquals(
    transport.resolved,
    [],
    "answering twice would turn the second answer into a rejection",
  );
  assertEquals(store.getState().decisions, []);
  store.dispose();
});

test("the store restores a decision it never saw live", async () => {
  const transport = new DecisionTransport();
  // A reloaded tab: the projection carries the decision, no socket asked.
  transport.decisions = [
    {
      requestId: "approval-9",
      kind: "approval",
      runId: "run-old",
      sessionId: "session-1",
      payload: { approvalTool: "write", approvalArgs: { path: "a.txt" } },
    },
  ];
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.loadRun("run-old");
  const state = store.getState();
  assertEquals(state.decisions.length, 1);
  assertEquals(state.decisions[0].requestId, "approval-9");
  assertEquals(state.decisions[0].toolName, "write");
  assertEquals(state.transcript.rows.at(-1)?.kind, "approval_request");

  await store.answerApproval("approval-9", false);
  assertEquals(transport.resolved, ["approval-9:false"]);
  assertEquals(
    transport.responded,
    [],
    "a restored decision is answered through the Core, not a dead socket",
  );
  assertEquals(store.getState().decisions, []);
  store.dispose();
});

test("a decision whose socket died is answered through the Core", async () => {
  const transport = new DecisionTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  transport.request({
    id: 11,
    method: "approval.request",
    params: {
      requestId: "approval-5",
      kind: "approval",
      runId: "run-real",
      sessionId: "session-1",
      payload: { approvalTool: "bash" },
    },
  });
  // The connection that asked is gone: the answer must not be lost with it.
  transport.deliverOverSocket = false;
  await store.answerApproval("approval-5", true);
  assertEquals(transport.responded, [{ id: 11, result: { approved: true } }]);
  assertEquals(transport.resolved, ["approval-5:true"]);
  assertEquals(store.getState().decisions, []);
  store.dispose();
});

test("a decision for another run is ignored", async () => {
  const transport = new DecisionTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  transport.request({
    id: 8,
    method: "question.request",
    params: {
      requestId: "question-2",
      kind: "question",
      runId: "some-other-run",
      sessionId: "session-1",
      payload: { questionText: "hm?" },
    },
  });
  assertEquals(store.getState().decisions, []);
  store.dispose();
});

test("answering a question delivers the answer verbatim", async () => {
  const transport = new DecisionTransport();
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.send("hello");
  transport.request({
    id: 9,
    method: "question.request",
    params: {
      requestId: "question-1",
      kind: "question",
      runId: "run-real",
      sessionId: "session-1",
      payload: { questionText: "which one?", questionOptions: ["a", "b"] },
    },
  });
  await store.answerQuestion("question-1", "b");
  assertEquals(transport.responded, [{ id: 9, result: { answer: "b" } }]);
  assertEquals(store.getState().decisions, []);
  store.dispose();
});

/** A transport that can issue reverse requests on demand. */
class DecisionTransport extends FakeTransport {
  requestListener: ((request: CoreDecisionRequest) => void) | undefined;
  responded: Array<{ id: string | number; result: unknown }> = [];
  resolved: string[] = [];
  /** When false, no socket can take the answer and the Core path must run. */
  deliverOverSocket = true;
  decisions: CoreDecision[] = [];

  override async listDecisions(): Promise<CoreDecision[]> {
    return this.decisions;
  }

  override respondDecision(
    request: CoreDecisionRequest,
    result: unknown,
  ): boolean {
    this.responded.push({ id: request.id, result });
    return this.deliverOverSocket;
  }

  override async resolveApproval(
    _sessionId: string,
    requestId: string,
    approved: boolean,
  ): Promise<void> {
    this.resolved.push(`${requestId}:${String(approved)}`);
  }

  override async resolveQuestion(
    _sessionId: string,
    requestId: string,
    answer: string,
  ): Promise<void> {
    this.resolved.push(`${requestId}:${answer}`);
  }

  override onDecisionRequest(
    listener: (request: CoreDecisionRequest) => void,
  ): () => void {
    this.requestListener = listener;
    return () => {
      this.requestListener = undefined;
    };
  }

  /** Issues one reverse request, exactly like the Core would. */
  request(request: CoreDecisionRequest): void {
    this.requestListener?.(request);
  }
}

test("the Runtime's deadline reaches the front end on both paths", async () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  // The live reverse request carries the deadline inside its body, so the
  // dialog the user answers can count down without another round trip.
  const live = withLiveDecision(foldFrames("run-1", []), {
    requestId: "approval-1",
    kind: "approval",
    toolName: "bash",
    expiresAt,
    live: true,
  });
  assertEquals(live.pending[0].expiresAt, expiresAt);
  assertEquals(live.rows.at(-1)?.detail?.expiresAt, expiresAt);
  // The restored projection carries it as its own field.
  const transport = new DecisionTransport();
  transport.decisions = [
    {
      requestId: "approval-9",
      kind: "approval",
      runId: "run-old",
      sessionId: "session-1",
      payload: { approvalTool: "write", approvalArgs: { path: "a.txt" } },
      expiresAt,
    },
  ];
  const store = new ConversationStore({ transport, workDir: "/work" });
  await store.open();
  await store.loadRun("run-old");
  const state = store.getState();
  assertEquals(state.decisions[0].expiresAt, expiresAt);
  assertEquals(state.transcript.rows.at(-1)?.detail?.expiresAt, expiresAt);
  // No deadline is projected as absent, never as an invented default.
  const unbounded = new DecisionTransport();
  unbounded.decisions = [
    {
      requestId: "approval-10",
      kind: "approval",
      runId: "run-old",
      sessionId: "session-1",
      payload: { approvalTool: "write" },
    },
  ];
  const other = new ConversationStore({
    transport: unbounded,
    workDir: "/work",
  });
  await other.open();
  await other.loadRun("run-old");
  assertEquals(other.getState().decisions[0].expiresAt, undefined);
  store.dispose();
  other.dispose();
});
