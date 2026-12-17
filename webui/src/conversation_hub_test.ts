// Tests for the WebUI conversation hub.
//
// The hub is what lets one browser tab keep several sessions running at once:
// switching tabs or closing one must never close another store's live
// subscription, and a reopened hidden tab reuses the same store/run instead of
// starting a second one.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { test } from "#testing";
import { ConversationHub } from "./conversation-hub.ts";
import type { ConversationState, ConversationTransport } from "./store.ts";
import type { CoreRuntimeEventFrame } from "../../sdk/events/mod.ts";

class FakeTransport implements ConversationTransport {
  readonly clientId = "hub-test";
  success = true;
  sessionSeq = 0;
  opened: string[] = [];
  prompts: Array<{ sessionId: string; text: string; runId: string }> = [];
  listeners = new Map<string, (frame: CoreRuntimeEventFrame) => void>();
  closedSubscriptions = 0;

  async createSession(workDir: string): Promise<string> {
    void workDir;
    this.sessionSeq += 1;
    return `session-${this.sessionSeq}`;
  }

  async openSession(sessionId: string): Promise<void> {
    this.opened.push(sessionId);
  }

  async transcript(): Promise<
    Array<{ role: "user" | "assistant"; text: string }>
  > {
    return [];
  }

  async prompt(sessionId: string, text: string): Promise<{ runId: string }> {
    const runId = `run-${this.prompts.length + 1}`;
    this.prompts.push({ sessionId, text, runId });
    return { runId };
  }

  async prepareInput(): Promise<never> {
    throw new Error("not used");
  }

  async cancelRun(): Promise<void> {}

  async replay(): Promise<CoreRuntimeEventFrame[]> {
    return [];
  }

  async subscribeRunEvents(
    sessionId: string,
    runId: string,
    listener: (frame: CoreRuntimeEventFrame) => void,
  ): Promise<{ close(): void }> {
    void sessionId;
    this.listeners.set(runId, listener);
    let closed = false;
    return {
      close: () => {
        if (closed) return;
        closed = true;
        this.closedSubscriptions += 1;
        this.listeners.delete(runId);
      },
    };
  }

  async listDecisions(): Promise<never[]> {
    return [];
  }

  respondDecision(): boolean {
    return false;
  }

  async resolveApproval(): Promise<void> {}
  async resolveQuestion(): Promise<void> {}
  onDecisionRequest(): () => void {
    return () => {};
  }
  setPassword(): void {}

  emit(
    runId: string,
    frame: Partial<CoreRuntimeEventFrame> & {
      sequence: number;
      eventType: string;
      terminal?: boolean;
    },
  ): void {
    const listener = this.listeners.get(runId);
    if (listener === undefined) return;
    listener({
      sessionId: "session",
      runId,
      sequence: frame.sequence,
      eventType: frame.eventType,
      payload: frame.payload ?? {},
      terminal: frame.terminal === true,
    } as CoreRuntimeEventFrame);
  }
}

function stateOf(
  hub: ConversationHub,
  sessionId: string,
): ConversationState | undefined {
  return hub.storeFor(sessionId)?.getState();
}

test("several conversations keep independent live runs in one hub", async () => {
  const transport = new FakeTransport();
  const hub = new ConversationHub({ transport, workDir: "/project-a" });
  const first = await hub.newConversation("/project-a");
  assert(first !== undefined);
  const second = await hub.newConversation("/project-b");
  assert(second !== undefined);
  assertEquals(
    hub.getState().tabs.map((tab) => tab.sessionId),
    [first, second],
  );
  assertEquals(
    hub.getState().tabs.map((tab) => tab.workDir),
    ["/project-a", "/project-b"],
  );
  assertEquals(hub.activeSessionId(), second);

  first; // both stores were created/opened independently
  const firstStore = hub.storeFor(first!);
  const secondStore = hub.storeFor(second!);
  assert(firstStore !== undefined && secondStore !== undefined);
  await firstStore!.send("first prompt");
  await secondStore!.send("second prompt");
  assertEquals(transport.prompts.length, 2);
  const [firstRun, secondRun] = transport.prompts.map((entry) => entry.runId);
  assertEquals(stateOf(hub, first!)?.phase, "running");
  assertEquals(stateOf(hub, second!)?.phase, "running");
  assert(hub.getState().runningSessionIds.includes(first!));
  assert(hub.getState().runningSessionIds.includes(second!));

  // Switching active tab does not close or reset either subscription.
  assert(hub.select(first!));
  assertEquals(hub.activeSessionId(), first);
  assertEquals(transport.closedSubscriptions, 0);

  transport.emit(firstRun!, {
    sequence: 1,
    eventType: "run_finished",
    terminal: true,
  });
  transport.emit(secondRun!, {
    sequence: 1,
    eventType: "run_finished",
    terminal: true,
  });
  assertEquals(stateOf(hub, first!)?.phase, "finished");
  assertEquals(stateOf(hub, second!)?.phase, "finished");
  assertEquals(hub.getState().runningSessionIds, []);

  hub.dispose();
});

test("a hidden tab keeps running and reopens with its transcript intact", async () => {
  const transport = new FakeTransport();
  const hub = new ConversationHub({ transport, workDir: "/project-a" });
  const first = await hub.newConversation("/project-a");
  const second = await hub.newConversation("/project-b");
  assert(first !== undefined && second !== undefined);
  const firstStore = hub.storeFor(first!)!;
  await firstStore.send("long task");
  const runId = transport.prompts[0]!.runId;

  hub.select(second!);
  hub.closeTab(first!);
  assertEquals(
    hub.getState().tabs.map((tab) => tab.sessionId),
    [second],
  );
  // The hidden store's live subscription is still open.
  assertEquals(transport.closedSubscriptions, 0);
  assert(hub.getState().runningSessionIds.includes(first!));
  transport.emit(runId, {
    sequence: 1,
    eventType: "run_finished",
    terminal: true,
  });
  assertEquals(stateOf(hub, first!)?.phase, "finished");

  // Re-selecting the session brings back the same store without re-opening it.
  const reopened = await hub.openSession(first!, "/project-a");
  assertEquals(reopened, firstStore);
  assert(hub.getState().tabs.some((tab) => tab.sessionId === first));
  assertEquals(transport.opened.filter((id) => id === first).length, 0);
  assertEquals(reopened?.getState().phase, "finished");
  hub.dispose();
});

test("opening persisted sessions resumes once and removeSession disposes", async () => {
  const transport = new FakeTransport();
  const hub = new ConversationHub({ transport, workDir: "/work" });
  await hub.openSession("persisted-1", "/other");
  await hub.openSession("persisted-1", "/other");
  assertEquals(transport.opened, ["persisted-1"]);
  assertEquals(hub.activeSessionId(), "persisted-1");
  hub.removeSession("persisted-1");
  assertEquals(hub.storeFor("persisted-1"), undefined);
  assertEquals(hub.getState().tabs.length, 0);
  hub.dispose();
});
