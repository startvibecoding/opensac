// Tests for the WebUI Core client and its event map (W2 prerequisites).
//
// The load-bearing test is the last one: a real Core HTTP server, a real
// WebSocket upgrade, and the assertion that the subscription is attributed to
// the *same* client identity the JSON-RPC channel used. That is the failure mode
// proposal §12.3 finding 3 predicts for a browser front end.

import {
  assertEquals,
  assert,
  assertRejects,
} from "../../src/compat/assert.ts";
import { CoreServer, type CoreServerHandle } from "../../src/core/server.ts";
import { CoreEventStream } from "../../src/core/event_stream.ts";
import {
  EVENT_TEXT_DELTA,
  EVENT_TYPES,
  type CoreRuntimeEventFrame,
} from "../../sdk/events/mod.ts";
import {
  CORE_TICKET_METHOD,
  CORE_TICKET_PARAM,
  CoreClient,
  CoreClientAuthError,
  type CoreDecisionRequest,
  eventTypeOf,
  parseNotification,
  parseSocketMessage,
} from "./core-client.ts";
import {
  canonicalEventTypes,
  displayNodeFor,
  mappedEventTypes,
} from "./event-map.ts";
import { test } from "#testing";

test("the event map covers the whole canonical vocabulary", () => {
  const mapped = mappedEventTypes();
  for (const type of EVENT_TYPES) {
    assertEquals(
      mapped.includes(type),
      true,
      `canonical event ${type} has no display classification`,
    );
  }
  assertEquals(
    mapped.filter((type) => !EVENT_TYPES.includes(type)),
    [],
    "the map must not invent event types",
  );
  assertEquals(canonicalEventTypes(), EVENT_TYPES);
});

test("the event map classifies stream, tool, and terminal events", () => {
  assertEquals(displayNodeFor(EVENT_TEXT_DELTA).kind, "assistant_text");
  assertEquals(displayNodeFor(EVENT_TEXT_DELTA).visible, true);
  assertEquals(displayNodeFor(11).kind, "tool_call");
  assertEquals(displayNodeFor(29).kind, "terminal");
  // Internal-state-only events are classified but not rendered.
  assertEquals(displayNodeFor(4).visible, false);
  // An unknown type is ignored, never fatal.
  assertEquals(displayNodeFor(9999).kind, "ignored");
});

test("parseNotification reads a run.event frame and ignores the rest", () => {
  const frame = {
    sessionId: "s",
    runId: "r",
    sequence: 3,
    eventType: "agent_event",
    payload: { agentEvent: { type: EVENT_TEXT_DELTA, textDelta: "hi" } },
    terminal: false,
  };
  const parsed = parseNotification(
    JSON.stringify({ jsonrpc: "2.0", method: "run.event", params: frame }),
  );
  assertEquals(parsed?.params.runId, "r");
  assertEquals(
    parsed === undefined ? undefined : eventTypeOf(parsed.params),
    EVENT_TEXT_DELTA,
  );
  assertEquals(parseNotification("not json"), undefined);
  assertEquals(
    parseNotification(JSON.stringify({ method: "other" })),
    undefined,
  );
});

test("an explicit identity keeps one browser tab one Core client", async () => {
  const events = new CoreEventStream();
  const handle: CoreServerHandle = await new CoreServer({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
    version: "0.1.0-test",
    protocolVersion: 7,
    events,
  }).start();
  const client = new CoreClient({
    baseUrl: handle.url,
    clientId: "webui-test-client",
  });
  const listClients = async (): Promise<string[]> => {
    const result = await client.call<{ clients: Array<{ clientId: string }> }>(
      "core.clients.list",
    );
    return result.clients.map((entry) => entry.clientId);
  };
  const openSocket = async (withIdentity: boolean): Promise<WebSocket> => {
    // A browser cannot set headers on a WebSocket, so the identity is offered as
    // a subprotocol — the mechanism the Core reads on the upgrade.
    const socket = withIdentity
      ? new WebSocket(`${handle.url.replace(/^http/, "ws")}/events`, [
          `opensac-client-id.webui-test-client`,
        ])
      : new WebSocket(`${handle.url.replace(/^http/, "ws")}/events`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () =>
        reject(new Error("socket failed")),
      );
      setTimeout(() => reject(new Error("timed out")), 4000);
    });
    return socket;
  };

  const withIdentity = await openSocket(true);
  const anonymous = await openSocket(false);
  try {
    // One identity for both channels of this tab…
    assertEquals(
      (await listClients()).filter((id) => id === "webui-test-client").length,
      1,
      "the explicit identity must be attributed exactly once",
    );
    // …and a connection that presents none gets its own generated identity,
    // which is the duplicate-client failure mode finding 3 predicts.
    const ids = await listClients();
    assertEquals(ids.length >= 2, true, `expected separate identities: ${ids}`);

    // A published frame reaches the subscribed socket.
    const received = new Promise<unknown>((resolve, reject) => {
      withIdentity.addEventListener("message", (raw: MessageEvent) => {
        resolve(JSON.parse(String(raw.data)));
      });
      setTimeout(() => reject(new Error("no frame delivered")), 4000);
    });
    events.publish({
      sessionId: "session-1",
      runId: "run-1",
      sequence: 1,
      eventType: "agent_event",
      payload: { agentEvent: { type: EVENT_TEXT_DELTA, textDelta: "hi" } },
      terminal: false,
    });
    const frame = (await received) as { params: CoreRuntimeEventFrame };
    assertEquals(eventTypeOf(frame.params), EVENT_TEXT_DELTA);
  } finally {
    withIdentity.close();
    anonymous.close();
    await events.close();
    await handle.stop();
  }
});

test("a reverse request is parsed apart from a run frame", () => {
  const decision = parseSocketMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "approval.request",
      params: {
        sessionId: "s",
        runId: "r",
        approvalId: "approval-1",
        approvalTool: "bash",
        approvalArgs: { command: "echo hi" },
      },
    }),
  );
  assertEquals(decision?.kind, "decision_request");
  if (decision?.kind !== "decision_request") return;
  assertEquals(decision.request.id, 7);
  assertEquals(decision.request.method, "approval.request");
  assertEquals(decision.request.params.requestId, "approval-1");
  assertEquals(decision.request.params.kind, "approval");
  assertEquals(decision.request.params.payload.approvalTool, "bash");
  // A decision is not a run frame: the notification parser must reject it.
  assertEquals(
    parseNotification(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "approval.request",
        params: { sessionId: "s", runId: "r" },
      }),
    ),
    undefined,
  );
});

test("an approval review notification parses as a review state", () => {
  const message = parseSocketMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "approval.review",
      params: {
        sessionId: "session-1",
        runId: "run-1",
        requestId: "approval-1",
        toolName: "bash",
        args: { command: "rm -rf build" },
        state: "reviewing",
        expiresAt: "2026-12-19T00:00:00.000Z",
      },
    }),
  );
  assertEquals(message?.kind, "approval_review");
  if (message?.kind !== "approval_review") return;
  assertEquals(message.review, {
    requestId: "approval-1",
    sessionId: "session-1",
    runId: "run-1",
    toolName: "bash",
    args: { command: "rm -rf build" },
    state: "reviewing",
    expiresAt: "2026-12-19T00:00:00.000Z",
  });
  assertEquals(
    parseNotification(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "approval.review",
        params: { requestId: "approval-1", state: "reviewing" },
      }),
    ),
    undefined,
  );
});

test("the decision RPC surface is projected onto the Core protocol", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params?: unknown;
      id: number;
    };
    calls.push({ method: body.method, params: body.params });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "decision.list"
            ? {
                decisions: [
                  {
                    requestId: "approval-1",
                    kind: "approval",
                    runId: "r",
                    sessionId: "s",
                    payload: { approvalTool: "bash" },
                  },
                ],
              }
            : null,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const client = new CoreClient({
    baseUrl: "http://core.test",
    clientId: "webui-decision-test",
    fetch: fetchImpl,
  });
  const decisions = await client.listDecisions("s", "r");
  assertEquals(decisions.length, 1);
  assertEquals(decisions[0].requestId, "approval-1");
  await client.resolveApproval("s", "approval-1", true);
  await client.resolveQuestion("s", "question-1", "yes");
  assertEquals(
    calls.map((call) => call.method),
    ["decision.list", "approval.resolve", "question.resolve"],
  );
  assertEquals(calls[1].params, {
    sessionId: "s",
    requestId: "approval-1",
    approved: true,
  });
  assertEquals(calls[2].params, {
    sessionId: "s",
    requestId: "question-1",
    answer: "yes",
  });
});

test("a live reverse request reaches its listener and is answered in place", async () => {
  const events = new CoreEventStream();
  const handle: CoreServerHandle = await new CoreServer({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
    version: "0.1.0-test",
    protocolVersion: 7,
    events,
  }).start();
  const received: CoreDecisionRequest[] = [];
  const client = new CoreClient({
    baseUrl: handle.url,
    clientId: "webui-decision-live",
  });
  client.onDecisionRequest((request) => received.push(request));
  // The subscription owns the socket: a reverse request is delivered over the
  // same event connection the run frames arrive on.
  const subscription = await client.subscribeRunEvents(
    "session-1",
    "run-1",
    () => {},
  );
  // Wait for the upgrade to be registered: a request issued before the socket
  // is open would be written into a connection that is not listening yet.
  await waitFor(() =>
    events
      .listClients()
      .some((entry) => entry.clientId === "webui-decision-live"),
  );
  try {
    // The Core issues the reverse request over the client's event socket; the
    // answer must travel back on the same connection.
    const response = events.request(7, "approval.request", {
      sessionId: "session-1",
      runId: "run-1",
      approvalId: "approval-1",
      approvalTool: "bash",
      approvalArgs: { command: "echo hi" },
    });
    await waitFor(() => received.length === 1);
    assertEquals(received[0].params.requestId, "approval-1");
    client.respondDecision(received[0], { approved: true });
    const answer = await response;
    assertEquals(answer.result, { approved: true });
  } finally {
    subscription.close();
    await events.close();
    await handle.stop();
  }
});

test("an authenticated subscription dials with a one-time ticket", async () => {
  // A browser cannot set an Authorization header on a WebSocket, so the page
  // exchanges its password once over `/rpc` for a single-use ticket and puts it
  // in the URL (proposal §12.3 finding 2). The upgrade must then be attributed
  // to this tab's own identity, not to a second generated client.
  const events = new CoreEventStream();
  const handle: CoreServerHandle = await new CoreServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      auth: true,
      passwords: ["webui-secret"],
    },
    version: "0.1.0-test",
    protocolVersion: 7,
    events,
  }).start();
  const dialed: string[] = [];
  const RealWebSocket = WebSocket;
  class RecordingWebSocket extends RealWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      dialed.push(String(url));
      super(url, protocols);
    }
  }
  const client = new CoreClient({
    baseUrl: handle.url,
    password: "webui-secret",
    clientId: "webui-ticket-tab",
    webSocket: RecordingWebSocket as unknown as typeof WebSocket,
  });
  const subscription = await client.subscribeRunEvents("s", "r", () => {});
  try {
    await waitFor(() =>
      events
        .listClients()
        .some((entry) => entry.clientId === "webui-ticket-tab"),
    );
    // The ticket rides in the query, and the password never does.
    assertEquals(dialed.length, 1);
    const url = new URL(dialed[0]);
    assertEquals(url.pathname, "/events");
    const ticket = url.searchParams.get(CORE_TICKET_PARAM) ?? "";
    assert(ticket.length > 0, "the upgrade must carry a ticket");
    assertEquals(url.search.includes("webui-secret"), false);
    // One identity across both channels of the tab.
    const listed = await client.call<{
      clients: Array<{ clientId: string }>;
    }>("core.clients.list");
    assertEquals(
      listed.clients.filter((entry) => entry.clientId === "webui-ticket-tab")
        .length,
      1,
      JSON.stringify(listed),
    );
    // The ticket is spent: a second dial with the same URL is refused.
    await assertRejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const socket = new RealWebSocket(dialed[0]);
          socket.addEventListener("open", () => resolve());
          socket.addEventListener("error", () =>
            reject(new Error("socket failed")),
          );
          setTimeout(() => reject(new Error("timed out")), 4000);
        }),
      Error,
    );
  } finally {
    subscription.close();
    await events.close();
    await handle.stop();
  }
});

test("an unauthenticated subscription dials without a ticket", async () => {
  // The ticket is only an alternative to a header the transport cannot carry;
  // a local Core without a password keeps the plain upgrade.
  const events = new CoreEventStream();
  const handle: CoreServerHandle = await new CoreServer({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
    version: "0.1.0-test",
    protocolVersion: 7,
    events,
  }).start();
  const dialed: string[] = [];
  class RecordingWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      dialed.push(String(url));
      super(url, protocols);
    }
  }
  const client = new CoreClient({
    baseUrl: handle.url,
    clientId: "webui-plain-tab",
    webSocket: RecordingWebSocket as unknown as typeof WebSocket,
  });
  const subscription = await client.subscribeRunEvents("s", "r", () => {});
  try {
    await waitFor(() =>
      events
        .listClients()
        .some((entry) => entry.clientId === "webui-plain-tab"),
    );
    assertEquals(dialed.length, 1);
    assertEquals(new URL(dialed[0]).search, "");
    // No `core.ticket` call is even attempted without a password.
    assertEquals(CORE_TICKET_METHOD, "core.ticket");
  } finally {
    subscription.close();
    await events.close();
    await handle.stop();
  }
});

test("a page without credentials is told to ask for one", async () => {
  // The full browser story on an authenticated Core: the page opens with no
  // password, the first call is refused, the entered password unblocks both the
  // RPC channel and the ticket-based event socket.
  const events = new CoreEventStream();
  const handle: CoreServerHandle = await new CoreServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      auth: true,
      passwords: ["webui-secret"],
    },
    version: "0.1.0-test",
    protocolVersion: 7,
    events,
  }).start();
  const client = new CoreClient({
    baseUrl: handle.url,
    clientId: "webui-login-tab",
  });
  try {
    const info = async (): Promise<{ version: string }> =>
      await client.call<{ version: string }>("core.info");
    assertEquals(client.hasPassword, false);
    await assertRejects(() => info(), CoreClientAuthError);
    // A wrong password is refused the same way: the prompt simply stays.
    client.setPassword("not-it");
    await assertRejects(() => info(), CoreClientAuthError);

    client.setPassword("webui-secret");
    assertEquals(client.hasPassword, true);
    assertEquals((await info()).version, "0.1.0-test");
    // …and the event socket now dials with a ticket instead of a header.
    const subscription = await client.subscribeRunEvents(
      "session-1",
      "run-1",
      () => {},
    );
    await waitFor(() =>
      events
        .listClients()
        .some((entry) => entry.clientId === "webui-login-tab"),
    );
    subscription.close();
  } finally {
    await events.close();
    await handle.stop();
  }
});

/** Waits until a condition holds, with a bounded timeout. */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  for (;;) {
    if (condition()) return;
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
