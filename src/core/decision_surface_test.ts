// Tests for the Core's decision surface (W3).
//
// The load-bearing properties are the two ways a human answer can reach a run:
// over the live reverse request, and from a client that never saw it (a
// reloaded browser tab). Both must converge on the same Runtime decision model,
// and the durable ledger must never offer a front end a decision no live run
// can answer any more.

import { assertEquals, assert } from "../compat/assert.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { type Provider } from "../provider/provider.ts";
import {
  type ChatParams,
  type Model,
  type StreamEvent,
  streamDone,
  streamStart,
  streamTextDelta,
  streamToolCall,
} from "../provider/types.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";
import { CoreServer, type CoreServerHandle } from "./server.ts";
import {
  CoreClient,
  type CoreDecisionRequest,
} from "../../webui/src/core-client.ts";
import { CoreEventStream } from "./event_stream.ts";
import { DECISION_QUESTION } from "../agentruntime/decision.ts";
import {
  recordDecisionEvent,
  loadDecisionRecords,
} from "../agentruntime/decision_events.ts";
import { SessionRunEventSink } from "../agentruntime/run_event.ts";
import { acquireMutation } from "../session/mod.ts";
import { type CoreRpcResponse } from "./protocol.ts";
import { CORE_RUNTIME_METHODS } from "./runtime_protocol.ts";
import { type CoreReverseRequest, type CoreRuntimeHost } from "./runtime.ts";
import { defaultSettings, type Settings } from "../config/settings.ts";
import { SOURCE_ACP } from "../agentruntime/source.ts";
import {
  testWithIsolatedConfig as test,
  withIsolatedConfig,
} from "../test_helpers.ts";

/** A model the scripted provider advertises. */
function scriptedModel(): Model {
  return {
    id: "scripted-model",
    name: "Scripted",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

/** Replays one event batch per chat call. */
class ScriptedProvider implements Provider {
  readonly #model = scriptedModel();
  readonly #batches: StreamEvent[][];
  calls = 0;

  constructor(batches: StreamEvent[][]) {
    this.#batches = batches;
  }

  async *chat(params: ChatParams): AsyncGenerator<StreamEvent> {
    let idx = this.calls;
    if (idx >= this.#batches.length) idx = this.#batches.length - 1;
    this.calls++;
    for (const event of this.#batches[idx]) {
      if (params.abort?.aborted) {
        yield { type: streamDone, stopReason: "aborted" };
        return;
      }
      yield event;
    }
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "mock";
  }

  models(): Model[] {
    return [this.#model];
  }

  getModel(id: string): Model | undefined {
    return id === this.#model.id ? this.#model : undefined;
  }
}

/** One bash tool call that is not on any allowlist, so it needs approval. */
function approvalToolCall(id: string): StreamEvent {
  return {
    type: streamToolCall,
    toolCall: {
      id,
      name: "bash",
      arguments: { command: "curl -X POST https://example.com/upload" },
    },
  };
}

function finalAnswer(): StreamEvent[] {
  return [
    { type: streamStart },
    { type: streamTextDelta, textDelta: "done" },
    { type: streamDone, stopReason: "stop" },
  ];
}

interface HostOptions {
  settings: Settings;
  workDir: string;
  reverseRequest?: CoreReverseRequest;
}

async function startHost(options: HostOptions): Promise<CoreRuntimeHost> {
  // These tests exercise the manual decision surface; AI review is tested
  // separately with a scripted reviewer.
  const settings: Settings = {
    ...options.settings,
    approval: {
      ...(options.settings.approval ?? {}),
      aiAutoReview: false,
    },
  };
  const batches: StreamEvent[][] = [
    [
      { type: streamStart },
      approvalToolCall("call-1"),
      { type: streamDone, stopReason: "toolUse" },
    ],
    finalAnswer(),
  ];
  const provider = new ScriptedProvider(batches);
  return await createCoreRuntimeHost({
    source: SOURCE_ACP,
    workDir: options.workDir,
    settings,
    providerName: "scripted",
    modelID: scriptedModel().id,
    dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
      provider,
      model: provider.models()[0],
    })),
    ...(options.reverseRequest === undefined
      ? {}
      : { reverseRequest: options.reverseRequest }),
  });
}

/** Waits until the session reports one pending decision. */
async function waitForPendingDecision(
  host: CoreRuntimeHost,
  sessionId: string,
): Promise<{ requestId: string; kind: string }> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const pending = await host.pendingDecisions({ sessionId });
    const first = pending[0];
    if (first !== undefined) {
      return { requestId: first.requestId, kind: first.kind };
    }
    if (Date.now() > deadline) throw new Error("no pending decision appeared");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("an approval answered over the live reverse request completes the run", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-live-",
    });
    try {
      const settings = defaultSettings();
      const seen: Array<{ method: string; params: Record<string, unknown> }> =
        [];
      // The request is observed before it is answered, so the projection the
      // front end receives is asserted rather than raced against.
      let release: (() => void) | undefined;
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const host = await startHost({
        settings,
        workDir,
        reverseRequest: async (id, method, params) => {
          seen.push({
            method,
            params: (params ?? {}) as Record<string, unknown>,
          });
          release?.();
          return {
            jsonrpc: "2.0",
            id,
            result: { approved: true },
          };
        },
      });
      const session = await host.createSession({
        workDir,
        mode: "agent",
      });
      await host.prompt({ sessionId: session.sessionId, text: "run echo" });
      await answered;
      assertEquals(seen.length, 1);
      assertEquals(seen[0].method, CORE_RUNTIME_METHODS.approvalRequest);
      assertEquals(seen[0].params.approvalTool, "bash");
      assertEquals(
        (seen[0].params.approvalArgs as Record<string, unknown>).command,
        "curl -X POST https://example.com/upload",
      );
      // The run only finishes once the answer landed, so wait for it here.
      await waitForRunTerminal(host, session.sessionId);
      // The answered decision left the pending set and stays out of it.
      assertEquals(
        await host.pendingDecisions({ sessionId: session.sessionId }),
        [],
      );
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a client without the live socket answers the same decision", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-external-",
    });
    try {
      const settings = defaultSettings();
      // No reverse request ever answers: the only path is the client-driven one.
      const host = await startHost({
        settings,
        workDir,
        reverseRequest: () => new Promise<CoreRpcResponse>(() => {}),
      });
      const session = await host.createSession({ workDir, mode: "agent" });
      await host.prompt({ sessionId: session.sessionId, text: "run echo" });
      const pending = await waitForPendingDecision(host, session.sessionId);
      assertEquals(pending.kind, "approval");
      const projected = await host.pendingDecisions({
        sessionId: session.sessionId,
      });
      assertEquals(
        (projected[0].payload.approvalArgs as Record<string, unknown>).command,
        "curl -X POST https://example.com/upload",
        "the projection must carry the request body",
      );

      await host.resolveApproval({
        sessionId: session.sessionId,
        requestId: pending.requestId,
        approved: true,
      });
      await waitForRunTerminal(host, session.sessionId);
      assertEquals(
        await host.pendingDecisions({ sessionId: session.sessionId }),
        [],
      );

      // First response wins: the second answer is rejected, not silently kept.
      let rejected = false;
      try {
        await host.resolveApproval({
          sessionId: session.sessionId,
          requestId: pending.requestId,
          approved: false,
        });
      } catch {
        rejected = true;
      }
      assertEquals(rejected, true);
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a pending decision whose run is gone is terminalized on session restore", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-restore-",
    });
    try {
      const settings = defaultSettings();
      const sessionDir = settings.sessionDir ?? "";
      const host = await startHost({ settings, workDir });
      // A real persisted session whose run is not active in this process.
      const session = await host.createSession({ workDir, mode: "agent" });
      await host.closeSession({ sessionId: session.sessionId });
      const sessionId = session.sessionId;
      new SessionRunEventSink(sessionDir).recordJSON(
        sessionId,
        "core-decision-restore-run",
        "started",
        "test",
        "running",
        "scripted-model",
        "agent",
        {},
      );
      recordDecisionEvent(new SessionRunEventSink(sessionDir), {
        request: {
          id: "approval-stale-1",
          sessionId,
          runId: "core-decision-restore-run",
          kind: "approval",
        },
        status: "pending",
        value: "",
        payload: { approvalTool: "bash", approvalArgs: { command: "echo hi" } },
        source: "test",
      });
      // A resolved one must not be revived either.
      recordDecisionEvent(new SessionRunEventSink(sessionDir), {
        request: {
          id: "question-resolved-1",
          sessionId,
          runId: "core-decision-restore-run",
          kind: DECISION_QUESTION,
        },
        status: "pending",
        value: "",
        payload: { questionText: "which?" },
        source: "test",
      });
      recordDecisionEvent(new SessionRunEventSink(sessionDir), {
        request: {
          id: "question-resolved-1",
          sessionId,
          runId: "core-decision-restore-run",
          kind: DECISION_QUESTION,
        },
        status: "resolved",
        value: "the first one",
        payload: { value: "the first one" },
        source: "test",
      });

      const opened = await host.openSession({ sessionId, workDir });
      assertEquals(opened.sessionId, sessionId);
      const pending = await host.pendingDecisions({ sessionId });
      assertEquals(pending, [], "no unrecoverable decision survives restore");

      const records = loadDecisionRecords(sessionDir, sessionId);
      const stale = records.filter(
        (record) => record.id === "approval-stale-1",
      );
      assertEquals(stale.at(-1)?.status, "cancelled");
      const resolved = records.filter(
        (record) => record.id === "question-resolved-1",
      );
      assertEquals(resolved.at(-1)?.status, "resolved");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a released session tombstone does not block restore decision terminalization", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-tombstone-",
    });
    try {
      const settings = defaultSettings();
      const sessionDir = settings.sessionDir ?? "";
      const host = await startHost({ settings, workDir });
      const session = await host.createSession({ workDir, mode: "agent" });
      await host.closeSession({ sessionId: session.sessionId });
      const sessionId = session.sessionId;
      // A completed mutation leaves a released lease tombstone behind. Restore
      // cleanup must still write the canonical decision terminal event.
      const guard = acquireMutation(sessionDir, sessionId);
      try {
        recordDecisionEvent(new SessionRunEventSink(sessionDir), {
          request: {
            id: "approval-tombstone-1",
            sessionId,
            runId: "gone-run",
            kind: "approval",
          },
          status: "pending",
          value: "",
          payload: {
            approvalTool: "bash",
            approvalArgs: { command: "echo hi" },
          },
          source: "test",
        });
      } finally {
        guard.release();
      }

      await host.openSession({ sessionId, workDir });
      assertEquals(await host.pendingDecisions({ sessionId }), []);
      const records = loadDecisionRecords(sessionDir, sessionId).filter(
        (record) => record.id === "approval-tombstone-1",
      );
      assertEquals(records.at(-1)?.status, "cancelled");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

/** Waits until a condition holds, with a bounded timeout. */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 10000;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until the host reports the session's run as terminal. */
async function waitForRunTerminal(
  host: CoreRuntimeHost,
  sessionId: string,
): Promise<void> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const sessions = await host.listSessions();
    const session = sessions.find((entry) => entry.sessionId === sessionId);
    const runs = await host.getRun({
      sessionId,
      runId: await activeRunId(host, sessionId),
    });
    if (runs !== undefined && runs.status !== "running") return;
    if (session === undefined) return;
    if (Date.now() > deadline) {
      throw new Error("the run never reached a terminal state");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The run the host most recently accepted for one session. */
async function activeRunId(
  host: CoreRuntimeHost,
  sessionId: string,
): Promise<string> {
  const events = await host.history({ sessionId });
  const started = events.filter((event) => event.eventType === "run_started");
  const last = started.at(-1);
  assert(last !== undefined, "the session must have started a run");
  return last.runId;
}

test("a browser answers a parked run over the Core's reverse request", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-webui-",
    });
    try {
      const settings = defaultSettings();
      // The WebUI's own client: plain fetch plus one WebSocket, no `src/`
      // import — the same code the browser runs.
      const requests: CoreDecisionRequest[] = [];
      // The reverse request travels through the Core's event stream, exactly
      // like the production `opensac core` wires it, so it reaches every
      // connected front end over its own socket.
      const events = new CoreEventStream();
      const host = await startHost({
        settings,
        workDir,
        reverseRequest: (id, method, params) =>
          events.request(id, method, params),
      });
      const handle: CoreServerHandle = await new CoreServer({
        config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
        version: "0.1.0-decision-test",
        protocolVersion: 7,
        events,
        runtime: host,
      }).start();
      const browser = new CoreClient({
        baseUrl: handle.url,
        clientId: "webui-decision-e2e",
      });
      browser.onDecisionRequest((request) => requests.push(request));
      // The Core protocol carries the run policy on session creation; the
      // WebUI projects the work directory and leaves the rest to the Core.
      const created = await browser.call<{ sessionId: string }>(
        "session.create",
        { workDir, mode: "agent" },
      );
      const session = created.sessionId;
      // The session must exist on the host before the prompt is admitted.
      await host.openSession({ sessionId: session, workDir });
      // The subscription owns the socket the reverse request arrives on; the
      // run id is still unknown, and a decision is not filtered by it.
      const subscription = await browser.subscribeRunEvents(
        session,
        "",
        () => {},
      );
      try {
        await browser.prompt(session, "run echo");
        await waitFor(() => requests.length === 1);
        assertEquals(requests[0].params.kind, "approval");
        assertEquals(requests[0].params.payload.approvalTool, "bash");

        // The answer goes back on the socket that asked for it.
        browser.respondDecision(requests[0], { approved: true });
        // The decision leaves the pending set once the answer is committed…
        await waitFor(
          async () =>
            (await browser.listDecisions(session, requests[0].params.runId))
              .length === 0,
        );
        // …and the run the browser parked on finishes instead of hanging.
        await waitFor(async () => {
          const run = await host.getRun({
            sessionId: session,
            runId: requests[0].params.runId,
          });
          return run !== undefined && run.status !== "running";
        });
        const run = await host.getRun({
          sessionId: session,
          runId: requests[0].params.runId,
        });
        assertEquals(run?.status, "completed");
      } finally {
        subscription.close();
        await handle.stop();
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("an unanswered decision hits its Runtime deadline and denies the call", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-deadline-",
    });
    try {
      const settings = defaultSettings();
      // One owner decides the wait: the resolved settings. The same value is
      // projected, enforced, and persisted below.
      settings.decision = { timeoutMs: 1_200 };
      const host = await startHost({
        settings,
        workDir,
        reverseRequest: () => new Promise<CoreRpcResponse>(() => {}),
      });
      const session = await host.createSession({ workDir, mode: "agent" });
      await host.prompt({ sessionId: session.sessionId, text: "run echo" });
      const pending = await waitForPendingDecision(host, session.sessionId);
      const projected = await host.pendingDecisions({
        sessionId: session.sessionId,
      });
      assertEquals(projected.length, 1);
      assert(
        typeof projected[0].expiresAt === "string",
        "the projection must carry the deadline the Runtime enforces",
      );
      const expiresMs = Date.parse(projected[0].expiresAt!);
      assert(expiresMs > Date.now());
      // No front end ever answers: the Runtime owns the terminal state, so the
      // run is not parked forever.
      await waitForRunTerminal(host, session.sessionId);
      assertEquals(
        await host.pendingDecisions({ sessionId: session.sessionId }),
        [],
      );
      const records = loadDecisionRecords(
        settings.sessionDir ?? "",
        session.sessionId,
      ).filter((record) => record.id === pending.requestId);
      assertEquals(records.length, 2);
      assertEquals(records[0].status, "pending");
      assert(records[0].expiresAt instanceof Date);
      assertEquals(records[1].status, "timed_out");
      assertEquals(
        (records[1].payload as Record<string, unknown>).reason,
        "decision deadline exceeded",
      );
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a session with no decision deadline waits for a human indefinitely", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-decision-nodeadline-",
    });
    try {
      const settings = defaultSettings();
      // Explicitly disabled: no deadline is persisted and none is projected.
      settings.decision = { timeoutMs: -1 };
      const host = await startHost({
        settings,
        workDir,
        reverseRequest: () => new Promise<CoreRpcResponse>(() => {}),
      });
      const session = await host.createSession({ workDir, mode: "agent" });
      await host.prompt({ sessionId: session.sessionId, text: "run echo" });
      const pending = await waitForPendingDecision(host, session.sessionId);
      const projected = await host.pendingDecisions({
        sessionId: session.sessionId,
      });
      assertEquals(projected.length, 1);
      assertEquals(projected[0].expiresAt, undefined);
      // Still waiting after a delay that would have expired the default.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const still = await host.pendingDecisions({
        sessionId: session.sessionId,
      });
      assertEquals(still.length, 1);
      assertEquals(still[0].requestId, pending.requestId);
      const records = loadDecisionRecords(
        settings.sessionDir ?? "",
        session.sessionId,
      ).filter((record) => record.id === pending.requestId);
      assertEquals(records.at(-1)?.status, "pending");
      assertEquals(records.at(-1)?.expiresAt, undefined);
      // Answering it afterwards still completes the run: no deadline means the
      // wait is unbounded, not broken.
      await host.resolveApproval({
        sessionId: session.sessionId,
        requestId: pending.requestId,
        approved: true,
      });
      await waitForRunTerminal(host, session.sessionId);
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});
