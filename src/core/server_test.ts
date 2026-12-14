import { runtime } from "../platform/runtime.ts";
import type { NetAddr } from "../platform/runtime.ts";
import { assertEquals, assert, assertRejects } from "../compat/assert.ts";
import { type ResolvedCoreConfig } from "./config.ts";
import { CORE_CLIENT_ID_HEADER, CoreAuth } from "./auth.ts";
import { CORE_ERROR_ACTIVE_WORK, CORE_METHODS } from "./protocol.ts";
import { CoreTicketAuthority } from "./ticket.ts";
import { CoreServer, type CoreServerHandle } from "./server.ts";
import { CORE_RUNTIME_METHODS } from "./runtime_protocol.ts";
import type { CoreRuntimeHost } from "./runtime.ts";
import { test } from "#testing";

const TEST_VERSION = "0.1.0-test";
const TEST_PROTOCOL_VERSION = 7;

function config(
  overrides: Partial<ResolvedCoreConfig> = {},
): ResolvedCoreConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    auth: false,
    passwords: [],
    ...overrides,
  };
}

async function startServer(
  overrides: Partial<ResolvedCoreConfig> = {},
): Promise<CoreServerHandle> {
  const server = new CoreServer({
    config: config(overrides),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
  });
  return await server.start();
}

async function stopServer(handle: CoreServerHandle): Promise<void> {
  try {
    await handle.stop();
  } finally {
    await handle.stop();
  }
}

test("CoreServer exposes unauthenticated health on an ephemeral port", async () => {
  const handle = await startServer();
  try {
    const response = await fetch(new URL("/health", handle.url));
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { healthy: true });
    assertEquals(handle.address.transport, "tcp");
    assertEquals((handle.address as NetAddr).port > 0, true);
    assertEquals(
      handle.url.includes(String((handle.address as NetAddr).port)),
      true,
    );
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer keeps health public when authentication is enabled", async () => {
  const handle = await startServer({
    auth: true,
    passwords: ["health-secret", "other-secret"],
  });
  try {
    const response = await fetch(
      new URL("/health?password=health-secret", handle.url),
    );
    assertEquals(response.status, 200);
    const text = await response.text();
    assertEquals(JSON.parse(text), { healthy: true });
    assertEquals(text.includes("health-secret"), false);
    assertEquals(text.includes("other-secret"), false);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer serves core.health and core.info without private configuration", async () => {
  const handle = await startServer({
    auth: true,
    passwords: ["rpc-secret"],
  });
  try {
    const health = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: {
        authorization: "Bearer rpc-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: CORE_METHODS.health,
      }),
    });
    assertEquals(health.status, 200);
    const healthBody = await health.json();
    assertEquals(healthBody, {
      jsonrpc: "2.0",
      id: 1,
      result: {
        healthy: true,
        version: TEST_VERSION,
        protocolVersion: TEST_PROTOCOL_VERSION,
      },
    });

    const info = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { authorization: "Bearer rpc-secret" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "info-1",
        method: CORE_METHODS.info,
      }),
    });
    assertEquals(info.status, 200);
    const infoBody = await info.json();
    assertEquals(infoBody, {
      jsonrpc: "2.0",
      id: "info-1",
      result: {
        version: TEST_VERSION,
        protocolVersion: TEST_PROTOCOL_VERSION,
        coreProtocolVersion: 1,
        features: [
          CORE_METHODS.health,
          CORE_METHODS.info,
          CORE_METHODS.shutdown,
          CORE_METHODS.clientsList,
          CORE_METHODS.ticket,
          ...Object.values(CORE_RUNTIME_METHODS),
        ],
      },
    });
    const text = JSON.stringify(infoBody);
    for (const secret of [
      "rpc-secret",
      "127.0.0.1",
      "pid",
      "passwords",
      "provider",
    ]) {
      assertEquals(text.includes(secret), false, secret);
    }
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer allows unauthenticated RPC when auth is disabled", async () => {
  const handle = await startServer({ passwords: ["ignored-secret"] });
  try {
    const response = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: CORE_METHODS.health,
      }),
    });
    assertEquals(response.status, 200);
    assertEquals((await response.json()).result.healthy, true);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer accepts any configured Bearer password", async () => {
  const handle = await startServer({
    auth: true,
    passwords: ["one-secret", "two-secret"],
  });
  try {
    for (const password of ["one-secret", "two-secret"]) {
      const response = await fetch(new URL("/rpc", handle.url), {
        method: "POST",
        headers: { authorization: `Bearer ${password}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: CORE_METHODS.health,
        }),
      });
      assertEquals(response.status, 200, password);
      assertEquals((await response.json()).result.healthy, true, password);
    }
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer rejects missing or wrong passwords only from the auth header", async () => {
  const handle = await startServer({
    auth: true,
    passwords: ["header-secret"],
  });
  try {
    const calls = [
      fetch(new URL("/rpc", handle.url), {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: CORE_METHODS.health,
        }),
      }),
      fetch(new URL("/rpc?password=header-secret", handle.url), {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: CORE_METHODS.health,
          params: { password: "header-secret" },
        }),
      }),
      fetch(new URL("/rpc", handle.url), {
        method: "POST",
        headers: { authorization: "Bearer wrong-secret" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: CORE_METHODS.health,
        }),
      }),
      fetch(new URL("/rpc", handle.url), {
        method: "POST",
        headers: { authorization: "Basic header-secret" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: CORE_METHODS.health,
        }),
      }),
      fetch(new URL("/rpc", handle.url), {
        method: "POST",
        headers: { authorization: "Bearer " },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: CORE_METHODS.health,
        }),
      }),
    ];
    for (const call of calls) {
      const response = await call;
      assertEquals(response.status, 401);
      const body = await response.json();
      assertEquals(body.jsonrpc, "2.0");
      assertEquals(typeof body.error.code, "number");
      assertEquals(typeof body.error.message, "string");
      assertEquals(JSON.stringify(body).includes("header-secret"), false);
    }
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer returns JSON-RPC errors for malformed and unknown RPC input", async () => {
  const handle = await startServer();
  try {
    const invalidJson = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      body: "{not-json",
    });
    assertEquals(invalidJson.status, 400);
    assertEquals(await invalidJson.json(), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });

    const invalidRequest = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: 1,
        method: CORE_METHODS.health,
      }),
    });
    assertEquals(invalidRequest.status, 400);
    const invalidBody = await invalidRequest.json();
    assertEquals(invalidBody.jsonrpc, "2.0");
    assertEquals(invalidBody.error.code, -32600);

    const unknown = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "unknown",
        method: "core.missing",
      }),
    });
    assertEquals(unknown.status, 200);
    assertEquals((await unknown.json()).error.code, -32601);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer returns a JSON-RPC error for unknown routes", async () => {
  const handle = await startServer();
  try {
    const response = await fetch(new URL("/does-not-exist", handle.url));
    assertEquals(response.status, 404);
    assertEquals(await response.json(), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32601, message: "Not found" },
    });
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer refuses authentication with no configured passwords", async () => {
  const server = new CoreServer({
    config: config({ auth: true, passwords: [] }),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
  });
  await assertRejects(() => server.start(), Error, "password");
});

test("CoreAuth ignores URL and JSON-RPC params and uses only Bearer auth", () => {
  const protectedConfig = config({ auth: true, passwords: ["header-only"] });
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc?password=header-only", {
        method: "POST",
        body: JSON.stringify({ password: "header-only" }),
      }),
      protectedConfig,
    ),
    false,
  );
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc", {
        headers: { authorization: "Bearer header-only" },
      }),
      protectedConfig,
    ),
    true,
  );
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc", {
        headers: { authorization: "bearer header-only" },
      }),
      protectedConfig,
    ),
    true,
  );
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc", {
        headers: { authorization: "Bearer " },
      }),
      protectedConfig,
    ),
    false,
  );
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc", {
        headers: { authorization: "Basic header-only" },
      }),
      protectedConfig,
    ),
    false,
  );
  assertEquals(
    CoreAuth.authenticate(
      new Request("http://core.test/rpc"),
      config({ auth: false, passwords: [] }),
    ),
    true,
  );
});

async function waitForShutdownHook(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the shutdown hook");
}

test("CoreServer acknowledges core.shutdown and invokes the shutdown hook", async () => {
  let shutdownCalls = 0;
  const server = new CoreServer({
    config: config(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    onShutdown: () => {
      shutdownCalls++;
    },
  });
  const handle = await server.start();
  try {
    const response = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "stop-1",
        method: CORE_METHODS.shutdown,
      }),
    });
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
      jsonrpc: "2.0",
      id: "stop-1",
      result: { ok: true },
    });
    await waitForShutdownHook(() => shutdownCalls === 1);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer refuses shutdown during active work unless forced", async () => {
  let shutdownCalls = 0;
  const runtime = {
    hasActiveWork: () => true,
    close: () => Promise.resolve(),
  } as unknown as CoreRuntimeHost;
  const server = new CoreServer({
    config: config(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    runtime,
    onShutdown: () => {
      shutdownCalls++;
    },
  });
  const handle = await server.start();
  try {
    const refused = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "stop-busy",
        method: CORE_METHODS.shutdown,
      }),
    });
    const refusedBody = (await refused.json()) as {
      error?: { code?: number; message?: string };
    };
    assertEquals(refusedBody.error?.code, CORE_ERROR_ACTIVE_WORK);
    assertEquals(refusedBody.error?.message?.includes("active work"), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(shutdownCalls, 0);

    const forced = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "stop-force",
        method: CORE_METHODS.shutdown,
        params: { force: true },
      }),
    });
    assertEquals(await forced.json(), {
      jsonrpc: "2.0",
      id: "stop-force",
      result: { ok: true },
    });
    await waitForShutdownHook(() => shutdownCalls === 1);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer rejects core.shutdown when no shutdown hook is wired", async () => {
  const handle = await startServer();
  try {
    const response = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: CORE_METHODS.shutdown,
      }),
    });
    const body = (await response.json()) as {
      error?: { code?: number; message?: string };
    };
    assertEquals(body.error?.code, -32601);
  } finally {
    await stopServer(handle);
  }
});

test("CoreServer ignores a core.shutdown notification", async () => {
  let shutdownCalls = 0;
  const server = new CoreServer({
    config: config(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    onShutdown: () => {
      shutdownCalls++;
    },
  });
  const handle = await server.start();
  try {
    const response = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: CORE_METHODS.shutdown,
      }),
    });
    assertEquals(response.status, 204);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(shutdownCalls, 0);
  } finally {
    await stopServer(handle);
  }
});

test("the events upgrade reads a client id from the offered subprotocol", async () => {
  // A browser cannot set request headers on a WebSocket, so the identity a
  // front end uses on its JSON-RPC channel travels as an offered subprotocol
  // (proposal §12.3 finding 3). Without it the upgrade would be attributed to a
  // second, generated client.
  const handle = await startServer();
  const socket = new WebSocket(`${handle.url.replace(/^http/, "ws")}/events`, [
    "opensac-client-id.webui-tab-1",
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () =>
        reject(new Error("socket failed")),
      );
      setTimeout(() => reject(new Error("timed out")), 4000);
    });
    const listed = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "core.clients.list",
      }),
    });
    const body = (await listed.json()) as {
      result: { clients: Array<{ clientId: string }> };
    };
    assertEquals(
      body.result.clients.filter((entry) => entry.clientId === "webui-tab-1")
        .length,
      1,
      "the upgrade must be attributed to the offered identity",
    );
  } finally {
    socket.close();
    await stopServer(handle);
  }
});

/** Calls one Core JSON-RPC method over HTTP and returns the decoded body. */
async function rpc(
  handle: CoreServerHandle,
  method: string,
  params?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(new URL("/rpc", handle.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });
  return { status: response.status, body: (await response.json()) as never };
}

/** Opens one `/events` socket, resolving on open and rejecting on error. */
function openEventSocket(
  url: string,
  options: { subprotocols?: string[] } = {},
): { socket: WebSocket; opened: Promise<void> } {
  const socket = new WebSocket(url, options.subprotocols);
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("socket failed")));
    setTimeout(() => reject(new Error("timed out")), 4000);
  });
  return { socket, opened };
}

function eventSocketUrl(handle: CoreServerHandle, query = ""): string {
  return `${handle.url.replace(/^http/, "ws")}/events${query}`;
}

test("an authenticated event socket is reached with a one-time ticket", async () => {
  // A browser (and Node's global WebSocket) cannot set an Authorization header
  // on an upgrade, so an authenticated Core must accept the ticket that
  // `core.ticket` minted over the RPC channel instead (proposal §12.3 finding 2).
  const handle = await startServer({
    auth: true,
    passwords: ["ticket-secret"],
  });
  try {
    // The RPC channel names its own identity, exactly as the WebUI and the Node
    // Core client do, so the ticket is minted for the client that asked.
    const identity = {
      authorization: "Bearer ticket-secret",
      [CORE_CLIENT_ID_HEADER]: "webui-tab-1",
    };
    const minted = await rpc(
      handle,
      CORE_METHODS.ticket,
      {
        clientId: "webui-tab-1",
      },
      identity,
    );
    assertEquals(minted.status, 200);
    const result = minted.body.result as {
      ticket: string;
      clientId: string;
      expiresAt: number;
      ttlMs: number;
    };
    assertEquals(result.clientId, "webui-tab-1");
    assertEquals(typeof result.ticket, "string");
    assert(result.ticket.length > 0, "a ticket must not be empty");
    assert(result.expiresAt > Date.now(), "a ticket must be alive when minted");
    assert(result.ttlMs > 0, "the policy travels with the ticket");

    // The bare upgrade is refused: the ticket is the only query credential.
    await assertRejects(
      () => openEventSocket(eventSocketUrl(handle)).opened,
      Error,
    );
    // …and a bad ticket is refused too, never downgraded to anonymous.
    await assertRejects(
      () => openEventSocket(eventSocketUrl(handle, "?ticket=nope")).opened,
      Error,
    );

    const { socket, opened } = openEventSocket(
      eventSocketUrl(handle, `?ticket=${encodeURIComponent(result.ticket)}`),
    );
    await opened;
    try {
      // The ticket's identity is the socket's identity, so the RPC channel and
      // the event socket of one tab are one Core client (finding 3).
      const listed = await rpc(handle, CORE_METHODS.clientsList, undefined, {
        authorization: "Bearer ticket-secret",
      });
      const clients = (
        listed.body.result as {
          clients: Array<{ clientId: string }>;
        }
      ).clients;
      assertEquals(
        clients.filter((entry) => entry.clientId === "webui-tab-1").length,
        1,
        "the upgrade must be attributed to the ticketed identity",
      );
    } finally {
      socket.close();
    }

    // The ticket is spent: the same URL cannot open a second socket.
    await assertRejects(
      () =>
        openEventSocket(eventSocketUrl(handle, `?ticket=${result.ticket}`))
          .opened,
      Error,
    );
  } finally {
    await stopServer(handle);
  }
});

test("an expired ticket is refused and never refreshed", async () => {
  let now = 1_000_000;
  const tickets = new CoreTicketAuthority({
    ttlMs: 1_000,
    now: () => now,
  });
  const server = new CoreServer({
    config: config({ auth: true, passwords: ["ticket-secret"] }),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    tickets,
  });
  const handle = await server.start();
  try {
    const minted = await rpc(
      handle,
      CORE_METHODS.ticket,
      { clientId: "webui-tab-2" },
      {
        authorization: "Bearer ticket-secret",
        [CORE_CLIENT_ID_HEADER]: "webui-tab-2",
      },
    );
    const token = (minted.body.result as { ticket: string }).ticket;
    now += 5_000;
    await assertRejects(
      () => openEventSocket(eventSocketUrl(handle, `?ticket=${token}`)).opened,
      Error,
    );
  } finally {
    await stopServer(handle);
  }
});

test("core.ticket requires authentication and a client identity", async () => {
  const handle = await startServer({
    auth: true,
    passwords: ["ticket-secret"],
  });
  try {
    const anonymous = await rpc(handle, CORE_METHODS.ticket, {
      clientId: "webui-tab-3",
    });
    assertEquals(anonymous.status, 401);

    const noIdentity = await rpc(
      handle,
      CORE_METHODS.ticket,
      {},
      { authorization: "Bearer ticket-secret" },
    );
    assertEquals((noIdentity.body.error as { code: number }).code, -32602);

    // A ticket is minted for the caller and nobody else: naming another
    // client's identity is refused rather than silently re-bound.
    const foreign = await rpc(
      handle,
      CORE_METHODS.ticket,
      { clientId: "someone-else" },
      {
        authorization: "Bearer ticket-secret",
        [CORE_CLIENT_ID_HEADER]: "webui-tab-5",
      },
    );
    assertEquals((foreign.body.error as { code: number }).code, -32602);

    // A notification has nowhere to return the token to, so it must not mint.
    const notification = await fetch(new URL("/rpc", handle.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ticket-secret",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: CORE_METHODS.ticket,
        params: { clientId: "webui-tab-3" },
      }),
    });
    assertEquals(notification.status, 204);
  } finally {
    await stopServer(handle);
  }
});

test("an unauthenticated Core still accepts a bare event socket", async () => {
  // The ticket is only ever an alternative to a header the transport cannot
  // carry; with authentication off the plain upgrade is unchanged.
  const handle = await startServer();
  try {
    const { socket, opened } = openEventSocket(eventSocketUrl(handle), {
      subprotocols: ["opensac-client-id.webui-tab-4"],
    });
    await opened;
    try {
      const listed = await rpc(handle, CORE_METHODS.clientsList);
      const clients = (
        listed.body.result as {
          clients: Array<{ clientId: string }>;
        }
      ).clients;
      assertEquals(
        clients.filter((entry) => entry.clientId === "webui-tab-4").length,
        1,
      );
      // Nothing to exchange without authentication, so the method says so and
      // the client falls back to the plain upgrade it always used.
      const refused = await rpc(
        handle,
        CORE_METHODS.ticket,
        { clientId: "webui-tab-4" },
        { [CORE_CLIENT_ID_HEADER]: "webui-tab-4" },
      );
      assertEquals((refused.body.error as { code: number }).code, -32601);
    } finally {
      socket.close();
    }
  } finally {
    await stopServer(handle);
  }
});
