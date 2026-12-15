import { createServer } from "node:http";
import { runtime } from "../platform/runtime.ts";
import type { Conn, NetAddr } from "../platform/runtime.ts";
import { resolve as resolvePath } from "../compat/path.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "../compat/assert.ts";
import { type ResolvedCoreConfig } from "./config.ts";
import { CorePaths } from "./paths.ts";
import { type CoreRegistration, CoreRegistry } from "./registry.ts";
import {
  CORE_METHODS,
  coreError,
  type CoreInfo,
  coreResult,
} from "./protocol.ts";
import { CoreServer, type CoreServerHandle } from "./server.ts";
import {
  CORE_ERROR_SESSION_NOT_RESIDENT,
  CORE_RUNTIME_METHODS,
} from "./runtime_protocol.ts";
import {
  CoreClient,
  type CoreClientOptions,
  CoreClientProtocolError,
  CoreClientRpcError,
  CoreClientTransportError,
  CoreIncompatibleError,
  type CoreLauncher,
  CoreLauncherError,
  CoreStartupError,
} from "./client.ts";
import { defaultLauncherArgs } from "./client.ts";
import { test } from "#testing";

test("Core launcher resolves the Node entrypoint", () => {
  const nodeEntrypoint = new URL("./main.ts", import.meta.url).pathname;
  assertEquals(defaultLauncherArgs("/usr/local/bin/node", []), [
    nodeEntrypoint,
    "core",
  ]);
});

test("Core launcher refuses a non-Node runtime with an actionable error", () => {
  // The Deno entry path is gone. A stale `deno install` shim used to spawn
  // `deno core`, which Deno reports as `Module not found "file:///.../core"`.
  // The launcher names the real reason instead of passing that through.
  const error = assertThrows(
    () => defaultLauncherArgs("/usr/local/bin/deno"),
    CoreLauncherError,
  );
  assert(
    error.message.includes("Core child requires Node") &&
      error.message.includes("deno") &&
      error.message.includes("npm run install:cli"),
    `unexpected launcher error: ${error.message}`,
  );
});

test("Core launcher forwards the parent's loader flags to the Node child", () => {
  const nodeEntrypoint = new URL("./main.ts", import.meta.url).pathname;
  // A source checkout only runs because `--import` registers the `.tsx`
  // transpiler; dropping it makes the Core child die during module load. A
  // relative specifier is resolved against this cwd because the child may run
  // elsewhere, while a debugger/profiler flag is filtered out so the child can
  // never fight its parent for a port or a profile file.
  const preload = resolvePath(runtime.cwd(), "./scripts/test/preload.mjs");
  assertEquals(
    defaultLauncherArgs("/usr/local/bin/node", [
      "--inspect=127.0.0.1:9229",
      "--import",
      "./scripts/test/preload.mjs",
    ]),
    ["--import", preload, nodeEntrypoint, "core"],
  );
  // A bare package specifier stays bare: rewriting it against this process's
  // cwd would invent a path that does not exist.
  assertEquals(
    defaultLauncherArgs("/usr/local/bin/node", ["--import", "tsx"]),
    ["--import", "tsx", nodeEntrypoint, "core"],
  );
});

const TEST_VERSION = "0.1.0-client-test";
const TEST_PROTOCOL_VERSION = 17;
const EXPECTED_INFO: CoreInfo = {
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
};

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

function clientOptions(
  stateDir: string,
  overrides: Partial<CoreClientOptions> = {},
): CoreClientOptions {
  return {
    stateDir,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    config: config(),
    startTimeoutMs: 500,
    ...overrides,
  };
}

function registration(
  _stateDir: string,
  port: number,
  overrides: Partial<CoreRegistration> = {},
): CoreRegistration {
  return {
    id: "core-test",
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    pid: runtime.pid,
    host: "127.0.0.1",
    port,
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function withStateDir(
  test: (stateDir: string, paths: CorePaths) => Promise<void>,
): Promise<void> {
  const stateDir = await runtime.makeTempDir({
    prefix: "opensac-core-client-",
  });
  try {
    await test(stateDir, CorePaths.fromStateDir(stateDir));
  } finally {
    await runtime.remove(stateDir, { recursive: true });
  }
}

async function startServer(
  version = TEST_VERSION,
  protocolVersion = TEST_PROTOCOL_VERSION,
  overrides: Partial<ResolvedCoreConfig> = {},
): Promise<CoreServerHandle> {
  return await new CoreServer({
    config: config(overrides),
    version,
    protocolVersion,
  }).start();
}

async function writeRegistration(
  paths: CorePaths,
  value: CoreRegistration,
): Promise<void> {
  await new CoreRegistry(paths).write(value);
}

async function startProbe(
  handler: (request: Request) => Response | Promise<Response>,
): Promise<CoreServerHandle> {
  let resolveAddress!: (address: NetAddr) => void;
  const addressReady = new Promise<NetAddr>((resolve) => {
    resolveAddress = resolve;
  });
  const server = runtime.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => resolveAddress(address as NetAddr),
    },
    handler,
  );
  const address = await addressReady;
  return {
    address,
    url: `http://127.0.0.1:${address.port}`,
    stop: async () => {
      await server.shutdown();
      await server.finished;
    },
  };
}

test("CoreClient discovers a registered live Core and calls core.info", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));

      const discovered = await client.discover();
      assertEquals(discovered.status, "ready");
      if (discovered.status !== "ready") {
        throw new Error("expected ready discovery");
      }
      assertEquals(discovered.registration.id, "core-test");
      assertEquals(discovered.info, EXPECTED_INFO);
      assertEquals(await client.call("core.info"), EXPECTED_INFO);
      assertEquals((await client.health()).healthy, true);
    } finally {
      await handle.stop();
      await new CoreClient(clientOptions(stateDir)).close();
    }
  });
});

test("CoreClient returns an incompatible result for a version or protocol mismatch", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer(
      "other-version",
      TEST_PROTOCOL_VERSION + 1,
    );
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const discovered = await client.discover();

      assertEquals(discovered.status, "incompatible");
      if (discovered.status !== "incompatible") {
        throw new Error("expected incompatible discovery");
      }
      assert(discovered.error instanceof CoreIncompatibleError);
      assertEquals(discovered.error.expectedVersion, TEST_VERSION);
      assertEquals(discovered.error.actualVersion, "other-version");
      assertEquals(
        discovered.error.expectedProtocolVersion,
        TEST_PROTOCOL_VERSION,
      );
      assertEquals(
        discovered.error.actualProtocolVersion,
        TEST_PROTOCOL_VERSION + 1,
      );
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient does not contact a demonstrably dead registration", async () => {
  await withStateDir(async (stateDir, paths) => {
    let requests = 0;
    const handle = await startProbe(() => {
      requests++;
      return new Response(JSON.stringify({}), { status: 500 });
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, { pid: 999_999_99 }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const discovered = await client.discover();

      assertEquals(discovered.status, "stale");
      assertEquals(requests, 0);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient validates the endpoint even when a registration PID was reused", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, {
          id: "old-registration-with-reused-pid",
          pid: runtime.pid,
        }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const discovered = await client.discover();

      assertEquals(discovered.status, "ready");
      if (discovered.status !== "ready") {
        throw new Error("expected ready discovery");
      }
      assertEquals(
        discovered.registration.id,
        "old-registration-with-reused-pid",
      );
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient selects one configured password and never retries a call", async () => {
  await withStateDir(async (stateDir, paths) => {
    const requests: Array<{ method: string; authorization: string | null }> =
      [];
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      const authorization = request.headers.get("authorization");
      requests.push({ method: body.method, authorization });
      if (
        body.method === CORE_METHODS.info &&
        authorization === "Bearer server-second"
      ) {
        return new Response(
          JSON.stringify(coreResult(body.id, EXPECTED_INFO)),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        body.method === CORE_METHODS.health &&
        authorization === "Bearer server-second"
      ) {
        return new Response(
          JSON.stringify(
            coreResult(body.id, {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            }),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify(coreError(body.id, -32001, "authentication required")),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          password: "server-second",
          config: config({
            auth: true,
            passwords: ["client-first", "server-second"],
          }),
        }),
      );
      const discovered = await client.discover();
      assertEquals(discovered.status, "ready");
      assertEquals(requests.length, 2);
      assertEquals(requests[0].authorization, "Bearer server-second");

      requests.length = 0;
      const error = await assertRejects(
        () => client.call("test.method"),
        CoreClientRpcError,
      );
      assertEquals(error.code, -32001);
      assertEquals(requests.length, 1);
      assertEquals(requests[0].authorization, "Bearer server-second");
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient uses a deterministic default password until explicitly changed", async () => {
  await withStateDir(async (stateDir, paths) => {
    const requests: string[] = [];
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      const authorization = request.headers.get("authorization") ?? "";
      requests.push(authorization);
      if (authorization !== "Bearer right") {
        return new Response(
          JSON.stringify(coreError(body.id, -32001, "authentication required")),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      }
      const result =
        body.method === CORE_METHODS.info
          ? EXPECTED_INFO
          : {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            };
      return new Response(JSON.stringify(coreResult(body.id, result)), {
        headers: { "content-type": "application/json" },
      });
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          config: config({ auth: true, passwords: ["wrong", "right"] }),
        }),
      );
      assertEquals((await client.discover()).status, "unauthenticated");
      assertEquals(requests, ["Bearer wrong"]);

      client.setPassword("right");
      assertEquals((await client.discover()).status, "ready");
      assertEquals(requests.slice(1), ["Bearer right", "Bearer right"]);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient reports an unauthenticated registration without leaking passwords", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer(TEST_VERSION, TEST_PROTOCOL_VERSION, {
      auth: true,
      passwords: ["server-secret"],
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          config: config({ auth: true, passwords: ["wrong-secret"] }),
        }),
      );
      const discovered = await client.discover();
      assertEquals(discovered.status, "unauthenticated");
      assertEquals(JSON.stringify(discovered).includes("wrong-secret"), false);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient reports malformed registration as stale", async () => {
  await withStateDir(async (stateDir, paths) => {
    await runtime.mkdir(stateDir, { recursive: true });
    await runtime.writeTextFile(paths.registrationFile, "{not-json");
    const client = new CoreClient(clientOptions(stateDir));
    const discovered = await client.discover();
    assertEquals(discovered.status, "stale");
  });
});

test("CoreClient uses the configured Bearer header for authenticated discovery", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer(TEST_VERSION, TEST_PROTOCOL_VERSION, {
      auth: true,
      passwords: ["client-secret"],
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          config: config({ auth: true, passwords: ["client-secret"] }),
        }),
      );
      const discovered = await client.discover();
      assertEquals(discovered.status, "ready");
      assertEquals(
        (await client.call<CoreInfo>("core.info")).version,
        TEST_VERSION,
      );
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient surfaces JSON-RPC errors as a typed call error", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const error = await assertRejects(
        () => client.call("core.missing"),
        CoreClientRpcError,
      );
      if (!(error instanceof CoreClientRpcError)) {
        throw new Error("expected a typed Core RPC error");
      }
      assertEquals(error.code, -32601);
      assertEquals(error.message, "Method not found");
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient rejects a response whose JSON-RPC ID does not match", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startProbe(async (request) => {
      await request.json();
      return new Response(
        JSON.stringify(coreResult("different-id", { ok: true })),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      await assertRejects(() => client.call("test.method"), Error, "ID");
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient allows a null auth ID but rejects a non-null mismatch", async () => {
  await withStateDir(async (stateDir, paths) => {
    let authId: string | null = null;
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      if (body.method === CORE_METHODS.info) {
        return new Response(
          JSON.stringify(coreResult(body.id, EXPECTED_INFO)),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (body.method === CORE_METHODS.health) {
        return new Response(
          JSON.stringify(
            coreResult(body.id, {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            }),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify(coreError(authId, -32001, "authentication required")),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      assertEquals((await client.discover()).status, "ready");

      authId = null;
      await assertRejects(() => client.call("test.method"), CoreClientRpcError);
      authId = "wrong-id";
      await assertRejects(
        () => client.call("test.method"),
        CoreClientProtocolError,
        "ID",
      );
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient sends one non-batched JSON-RPC request", async () => {
  await withStateDir(async (stateDir, paths) => {
    const bodies: unknown[] = [];
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      bodies.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result:
            body.method === CORE_METHODS.info
              ? EXPECTED_INFO
              : body.method === CORE_METHODS.health
                ? {
                    healthy: true,
                    version: TEST_VERSION,
                    protocolVersion: TEST_PROTOCOL_VERSION,
                  }
                : { accepted: true },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      assertEquals((await client.discover()).status, "ready");
      bodies.length = 0;
      assertEquals(await client.call("test.method", { value: 3 }), {
        accepted: true,
      });
      assertEquals(bodies.length, 1);
      assert(Array.isArray(bodies[0]) === false);
      assertEquals((bodies[0] as { method: string }).method, "test.method");
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient reports malformed core.info without inventing actual values", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      assertEquals(body.method, CORE_METHODS.info);
      return new Response(
        JSON.stringify(coreResult(body.id, { malformed: true })),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const discovered = await client.discover();
      assertEquals(discovered.status, "incompatible");
      if (discovered.status !== "incompatible") {
        throw new Error("expected incompatible malformed info");
      }
      assertEquals(discovered.error.actualVersion, undefined);
      assertEquals(discovered.error.actualProtocolVersion, undefined);
      assertEquals(discovered.actualVersion, undefined);
      assertEquals(discovered.actualProtocolVersion, undefined);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient rechecks registration currency before caching discovery", async () => {
  await withStateDir(async (stateDir, paths) => {
    let requests = 0;
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      requests++;
      if (body.method === CORE_METHODS.info) {
        await writeRegistration(
          paths,
          registration(stateDir, handle.address.port, { id: "replacement" }),
        );
        return new Response(
          JSON.stringify(coreResult(body.id, EXPECTED_INFO)),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify(
          coreResult(body.id, {
            healthy: true,
            version: TEST_VERSION,
            protocolVersion: TEST_PROTOCOL_VERSION,
          }),
        ),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, { id: "original" }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      const discovered = await client.discover();
      assertEquals(discovered.status, "stale");
      assertEquals(requests, 2);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient ensureStarted coalesces concurrent launches and reuses a healthy Core", async () => {
  await withStateDir(async (stateDir, paths) => {
    let launches = 0;
    let handle: CoreServerHandle | undefined;
    const launcher: CoreLauncher = async () => {
      launches++;
      handle = await startServer();
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
    };
    const client = new CoreClient(clientOptions(stateDir, { launcher }));

    const first = client.ensureStarted();
    const second = client.ensureStarted();
    const results = await Promise.all([first, second]);
    assertEquals(results[0].status, "ready");
    assertEquals(results[1].status, "ready");
    assertEquals(launches, 1);

    const reused = await client.ensureStarted();
    assertEquals(reused.status, "ready");
    assertEquals(launches, 1);
    await handle?.stop();
  });
});

test("CoreClient polls after a launcher resolves before registration is ready", async () => {
  await withStateDir(async (stateDir, paths) => {
    let launches = 0;
    let handle: CoreServerHandle | undefined;
    const launcher: CoreLauncher = () => {
      launches++;
      setTimeout(async () => {
        handle = await startServer();
        await writeRegistration(
          paths,
          registration(stateDir, handle.address.port),
        );
      }, 5);
      return Promise.resolve();
    };
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 250 }),
    );

    const result = await client.ensureStarted();
    assertEquals(result.status, "ready");
    assertEquals(launches, 1);
    await handle?.stop();
  });
});

test("CoreClient bounds a response body that never completes", async () => {
  await withStateDir(async (stateDir, paths) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "ignored",
              result: EXPECTED_INFO,
            }),
          ),
        );
        setTimeout(() => {
          try {
            controller.close();
          } catch {
            // The request may have been aborted by the client timeout.
          }
        }, 250);
      },
    });
    const handle = await startProbe(
      () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          launcher: () => Promise.resolve(),
          startTimeoutMs: 20,
        }),
      );
      const started = Date.now();
      await assertRejects(() => client.ensureStarted(), CoreStartupError);
      assert(Date.now() - started < 150);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient aborts a late launcher and ignores its completion", async () => {
  await withStateDir(async (stateDir) => {
    let launchSignal: AbortSignal | undefined;
    let resolveLate!: () => void;
    let launchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      launchStarted = resolve;
    });
    const launcher: CoreLauncher = (signal) => {
      launchSignal = signal;
      launchStarted();
      return new Promise<void>((resolve) => {
        resolveLate = resolve;
      });
    };
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 20 }),
    );

    const pending = client.ensureStarted();
    await started;
    await assertRejects(() => pending, CoreStartupError);
    assertEquals(launchSignal?.aborted, true);
    resolveLate();
    await Promise.resolve();
    assertEquals((await client.discover()).status, "missing");
  });
});

test("CoreClient clears the request timer after fetch failure", async () => {
  await withStateDir(async (stateDir, paths) => {
    await writeRegistration(paths, registration(stateDir, 4096));
    const client = new CoreClient(clientOptions(stateDir));
    const originalFetch = globalThis.fetch;
    const originalClearTimeout = globalThis.clearTimeout;
    let clearedTimers = 0;
    globalThis.fetch = (() =>
      Promise.reject(new TypeError("offline"))) as typeof fetch;
    globalThis.clearTimeout = ((timer: number) => {
      clearedTimers++;
      originalClearTimeout(timer);
    }) as typeof clearTimeout;
    try {
      const discovered = await client.discover();
      assertEquals(discovered.status, "stale");
      assert(clearedTimers > 0);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});

test("CoreClient bounds a launcher that never resolves", async () => {
  await withStateDir(async (stateDir) => {
    const launcher: CoreLauncher = () => new Promise<void>(() => {});
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 20 }),
    );
    const error = await assertRejects(
      () => client.ensureStarted(),
      CoreStartupError,
    );
    assertEquals(error.timeoutMs, 20);
  });
});

test("CoreClient clears a failed startup so a later ensureStarted can retry", async () => {
  await withStateDir(async (stateDir) => {
    let launches = 0;
    const launcher: CoreLauncher = () => {
      launches++;
      return Promise.resolve();
    };
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 20 }),
    );

    await assertRejects(() => client.ensureStarted(), CoreStartupError);
    await assertRejects(() => client.ensureStarted(), CoreStartupError);
    assertEquals(launches, 2);
  });
});

test("CoreClient close clears discovered state without stopping the server", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      assertEquals((await client.discover()).status, "ready");
      await client.close();
      const rediscovered = await client.discover();
      assertEquals(rediscovered.status, "ready");
    } finally {
      await handle.stop();
    }
  });
});

function shutdownServer(): { server: CoreServer; calls: () => number } {
  let shutdownCalls = 0;
  const server = new CoreServer({
    config: config(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    onShutdown: () => {
      shutdownCalls++;
    },
  });
  return { server, calls: () => shutdownCalls };
}

async function waitForShutdownCall(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the core.shutdown hook");
}

test("CoreClient shutdown sends core.shutdown and validates the acknowledgement", async () => {
  await withStateDir(async (stateDir, paths) => {
    const { server, calls } = shutdownServer();
    const handle = await server.start();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        assertEquals(await client.shutdown(), { ok: true });
      } finally {
        await client.close();
      }
      await waitForShutdownCall(() => calls() === 1);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient shutdown works against a version-incompatible registered Core", async () => {
  await withStateDir(async (stateDir, paths) => {
    const { server, calls } = shutdownServer();
    const handle = await server.start();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      // A different expected version makes discovery report `incompatible`,
      // which is exactly the upgrade path `core stop` must still be able to
      // shut down gracefully.
      const client = new CoreClient(
        clientOptions(stateDir, { version: "9.9.9-incompatible" }),
      );
      try {
        const discovered = await client.discover();
        assertEquals(discovered.status, "incompatible");
        assertEquals(await client.shutdown(), { ok: true });
      } finally {
        await client.close();
      }
      await waitForShutdownCall(() => calls() === 1);
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient shutdown surfaces a method-not-found RPC error", async () => {
  await withStateDir(async (stateDir, paths) => {
    // A Core server without a shutdown hook behaves like an older build.
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        const error = await assertRejects(
          () => client.shutdown(),
          CoreClientRpcError,
        );
        assertEquals((error as CoreClientRpcError).code, -32601);
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient shutdown rejects an invalid acknowledgement shape", async () => {
  await withStateDir(async (stateDir, paths) => {
    const probe = await startProbe(async (request) => {
      const body = (await request.json()) as { id?: unknown };
      return new Response(
        JSON.stringify(
          coreResult((body.id ?? null) as string | number | null, {
            ok: false,
          }),
        ),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, probe.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        await assertRejects(
          () => client.shutdown(),
          CoreClientProtocolError,
          "invalid shape",
        );
      } finally {
        await client.close();
      }
    } finally {
      await probe.stop();
    }
  });
});

test("CoreClient shutdown fails when no Core is registered", async () => {
  await withStateDir(async (stateDir) => {
    const client = new CoreClient(clientOptions(stateDir));
    try {
      await assertRejects(
        () => client.shutdown(),
        Error,
        "no Core is registered",
      );
    } finally {
      await client.close();
    }
  });
});

test("CoreEventConnection correlates WebSocket requests with their responses", async () => {
  await withStateDir(async (stateDir, paths) => {
    // Regression: the pending map once stored raw ids but matched responses
    // through JSON.stringify(message.id), so subscribe/replay hung forever.
    const seen: string[] = [];
    let resolvePort!: (port: number) => void;
    const portReady = new Promise<number>((resolve) => {
      resolvePort = resolve;
    });
    const server = runtime.serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        onListen: (address) => resolvePort(address.port),
      },
      async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/rpc") {
          const body = (await request.json()) as {
            id?: unknown;
            method?: unknown;
          };
          const result =
            body.method === CORE_METHODS.info
              ? EXPECTED_INFO
              : {
                  healthy: true,
                  version: TEST_VERSION,
                  protocolVersion: TEST_PROTOCOL_VERSION,
                };
          return new Response(
            JSON.stringify(coreResult(body.id ?? null, result)),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (pathname === "/events") {
          const { socket, response } = runtime.upgradeWebSocket(request);
          socket.onmessage = (message) => {
            const body = JSON.parse(String(message.data)) as {
              id?: unknown;
              method?: unknown;
            };
            if (typeof body.method === "string") seen.push(body.method);
            socket.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id ?? null,
                result: { ok: true },
              }),
            );
          };
          return response;
        }
        return new Response("not found", { status: 404 });
      },
    );
    const port = await portReady;
    try {
      await writeRegistration(paths, registration(stateDir, port));
      const client = new CoreClient(clientOptions(stateDir));
      try {
        const events = await client.connectEvents();
        const bounded = <T>(operation: Promise<T>): Promise<T> =>
          Promise.race([
            operation,
            new Promise<never>((_resolve, reject) =>
              setTimeout(
                () => reject(new Error("event request timed out")),
                2_000,
              ),
            ),
          ]);
        await bounded(events.subscribe("session-1", "run-1", 0));
        const replay = await bounded(events.replay("session-1", "run-1", 0));
        assertEquals(seen, ["run.events.subscribe", "run.events.replay"]);
        assertEquals(replay, { ok: true });
        await events.close();
      } finally {
        await client.close();
      }
    } finally {
      await server.shutdown();
      await server.finished;
    }
  });
});

// ── startup and connection continuity across a Core restart ─────────────────

/** A free local port with nothing listening on it. */
async function closedEphemeralPort(): Promise<number> {
  const listener = runtime.listen({ hostname: "127.0.0.1", port: 0 });
  await listener.ready;
  const port = (listener.addr as NetAddr).port;
  listener.close();
  return port;
}

const requestEncoder = new TextEncoder();
const requestDecoder = new TextDecoder();

/** Reads one HTTP/1.1 request, headers and declared body, off a raw socket. */
async function readHttpRequest(conn: Conn): Promise<string> {
  const buffer = new Uint8Array(8192);
  let text = "";
  let headerEnd = -1;
  while (headerEnd < 0) {
    const read = await conn.read(buffer);
    if (read === null) return text;
    text += requestDecoder.decode(buffer.subarray(0, read));
    headerEnd = text.indexOf("\r\n\r\n");
  }
  const declared = /content-length:\s*(\d+)/i.exec(text.slice(0, headerEnd));
  const length = declared === null ? 0 : Number(declared[1]);
  const bodyStart = headerEnd + 4;
  while (text.length - bodyStart < length) {
    const read = await conn.read(buffer);
    if (read === null) break;
    text += requestDecoder.decode(buffer.subarray(0, read));
  }
  return text;
}

/**
 * A Core endpoint that answers discovery and then vanishes mid-request.
 *
 * Node reports the second shape as `client error (SendRequest): connection
 * closed before message completed`, so the socket has to be closed without an
 * answer rather than refused at connect time.
 */
async function startVanishingCore(): Promise<{
  address: NetAddr;
  dropped: () => number;
  stop(): Promise<void>;
}> {
  let dropped = 0;
  const listener = runtime.listen({ hostname: "127.0.0.1", port: 0 });
  await listener.ready;
  const address = listener.addr as NetAddr;
  const accepting = (async () => {
    while (true) {
      const conn = await listener.accept().catch(() => undefined);
      if (conn === undefined) return;
      void (async () => {
        try {
          const text = await readHttpRequest(conn);
          const method = /"method":"([^"]*)"/.exec(text)?.[1] ?? "";
          const id = /"id":("[^"]*"|\d+)/.exec(text)?.[1] ?? "1";
          if (method === CORE_METHODS.info || method === CORE_METHODS.health) {
            const result =
              method === CORE_METHODS.info
                ? EXPECTED_INFO
                : {
                    healthy: true,
                    version: TEST_VERSION,
                    protocolVersion: TEST_PROTOCOL_VERSION,
                  };
            const body = JSON.stringify(coreResult(JSON.parse(id), result));
            await conn.write(
              requestEncoder.encode(
                `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n` +
                  `content-length: ${
                    requestEncoder.encode(body).length
                  }\r\nconnection: close\r\n\r\n${body}`,
              ),
            );
          } else {
            // The Core is gone: the request arrived, the answer never does.
            dropped++;
          }
        } catch {
          // A socket that dies mid-read is a dropped request too.
        } finally {
          conn.close();
        }
      })();
    }
  })();
  return {
    address,
    dropped: () => dropped,
    stop: async () => {
      listener.close();
      await accepting;
    },
  };
}

/** Core-shaped probe: `/rpc` answers info/health, `/events` upgrades to WS. */
async function startCoreProbe(): Promise<CoreServerHandle> {
  let resolveAddress!: (address: NetAddr) => void;
  const addressReady = new Promise<NetAddr>((resolve) => {
    resolveAddress = resolve;
  });
  const server = runtime.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => resolveAddress(address as NetAddr),
    },
    async (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/events") {
        const { socket, response } = runtime.upgradeWebSocket(request);
        socket.onmessage = (message) => {
          const body = JSON.parse(String(message.data)) as { id?: unknown };
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? null,
              result: { ok: true },
            }),
          );
        };
        return response;
      }
      if (pathname !== "/rpc") {
        return new Response("not found", { status: 404 });
      }
      const body = (await request.json()) as { id?: unknown; method?: unknown };
      const result =
        body.method === CORE_METHODS.info
          ? EXPECTED_INFO
          : {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            };
      return new Response(JSON.stringify(coreResult(body.id ?? null, result)), {
        headers: { "content-type": "application/json" },
      });
    },
  );
  const address = await addressReady;
  return {
    address,
    url: `http://127.0.0.1:${address.port}`,
    stop: async () => {
      await server.shutdown();
      await server.finished;
    },
  };
}

test("CoreClient adopts a peer Core that registers after its own launcher exits", async () => {
  await withStateDir(async (stateDir, paths) => {
    let launches = 0;
    let handle: CoreServerHandle | undefined;
    const launcher: CoreLauncher = () => {
      launches++;
      // A spawned `opensac core` child that lost the Core lock to a peer (or
      // adopted that peer) exits instead of serving.
      return Promise.reject(
        new CoreLauncherError("Core child exited during startup (code 0)"),
      );
    };
    const peer = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      handle = await startServer();
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, { id: "peer" }),
      );
    })();
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 1_500 }),
    );
    try {
      const result = await client.ensureStarted();
      if (result.status !== "ready") {
        throw new Error(`expected ready discovery, got ${result.status}`);
      }
      assertEquals(result.registration.id, "peer");
      assertEquals(launches, 1);
    } finally {
      await peer.catch(() => undefined);
      await client.close();
      await handle?.stop();
    }
  });
});

test("CoreClient reports a launcher failure once the adoption window closes", async () => {
  await withStateDir(async (stateDir) => {
    const launcher: CoreLauncher = () =>
      Promise.reject(
        new CoreLauncherError("Core child exited during startup (code 1)"),
      );
    const client = new CoreClient(
      // Keep the startup deadline beyond the 2s launch-adoption grace so the
      // assertion exercises launcher-failure classification, not baseline I/O
      // timing under full-suite load.
      clientOptions(stateDir, { launcher, startTimeoutMs: 5_000 }),
    );

    const error = await assertRejects(
      () => client.ensureStarted(),
      CoreStartupError,
    );
    assert(
      error.message.startsWith("Core launcher failed:"),
      `unexpected message: ${error.message}`,
    );
    assert(error.cause instanceof CoreLauncherError);
  });
});

test("CoreClient reports a launcher failure that is not an Error", async () => {
  await withStateDir(async (stateDir) => {
    // A launcher is caller-supplied, so its rejection value is arbitrary.
    // A missing failure signal must not degrade into a deadline report that
    // hides why startup stopped.
    const launcher: CoreLauncher = () => Promise.reject(undefined);
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 5_000 }),
    );

    const error = await assertRejects(
      () => client.ensureStarted(),
      CoreStartupError,
    );
    assertEquals(error.message, "Core launcher failed");
  });
});

test("CoreClient reports a synchronous launcher throw as a launcher failure", async () => {
  await withStateDir(async (stateDir) => {
    const launcher: CoreLauncher = () => {
      throw new CoreLauncherError("Core child could not be started");
    };
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 5_000 }),
    );

    const error = await assertRejects(
      () => client.ensureStarted(),
      CoreStartupError,
    );
    assert(error.message.startsWith("Core launcher failed:"));
    assert(error.cause instanceof CoreLauncherError);
  });
});

test("late launch cleanup keeps a registration whose process is still alive", async () => {
  await withStateDir(async (stateDir, paths) => {
    let releaseLauncher!: () => void;
    const launcher: CoreLauncher = () =>
      new Promise<void>((resolve) => {
        releaseLauncher = resolve;
      });
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 500 }),
    );
    const error = await assertRejects(
      () => client.ensureStarted(),
      CoreStartupError,
    );
    assertEquals(
      error.message,
      "Core did not become ready before the startup deadline",
    );

    // A peer Core published its registration while our startup failed. Its
    // endpoint does not answer this probe, but its process is alive, so the
    // row is not demonstrably ours to delete.
    await writeRegistration(
      paths,
      registration(stateDir, await closedEphemeralPort(), { id: "peer" }),
    );
    releaseLauncher();
    await client.close();

    const current = await new CoreRegistry(paths).read();
    assert(current !== undefined, "peer registration was removed by cleanup");
    assertEquals(current.id, "peer");
  });
});

test("CoreClient reports a real cancellation ahead of a launcher failure", async () => {
  await withStateDir(async (stateDir) => {
    const controller = new AbortController();
    // A launcher that fails immediately, the way a child that lost the Core
    // lock does, while the caller gives up inside the adoption window.
    const launcher: CoreLauncher = () => {
      queueMicrotask(() =>
        controller.abort(new DOMException("caller gave up", "AbortError")),
      );
      return Promise.reject(
        new CoreLauncherError("Core child exited during startup (code 0)"),
      );
    };
    const client = new CoreClient(
      clientOptions(stateDir, { launcher, startTimeoutMs: 5_000 }),
    );

    const error = await assertRejects(
      () => client.ensureStarted(controller.signal),
      CoreStartupError,
    );
    // A caller that cancelled is a different failure from a launcher that
    // failed, and the caller is the one who has to hear about it.
    assertEquals(
      error.message,
      "Core startup was cancelled while waiting for readiness",
    );
  });
});

test("CoreClient call re-resolves a replacement Core after the endpoint refuses", async () => {
  await withStateDir(async (stateDir, paths) => {
    const servers: CoreServerHandle[] = [];
    try {
      const first = await startCoreProbe();
      servers.push(first);
      await writeRegistration(
        paths,
        registration(stateDir, first.address.port, { id: "first" }),
      );
      const client = new CoreClient(
        clientOptions(stateDir, { takeoverWaitMs: 1_000 }),
      );
      try {
        assertEquals(await client.call("core.info"), EXPECTED_INFO);

        // The Core restarts: the endpoint in use goes away and the
        // replacement publishes its registration a moment later.
        await first.stop();
        const second = await startCoreProbe();
        servers.push(second);
        assert(second.address.port !== first.address.port);
        setTimeout(() => {
          void writeRegistration(
            paths,
            registration(stateDir, second.address.port, { id: "second" }),
          );
        }, 30);

        assertEquals(await client.call("core.info"), EXPECTED_INFO);
      } finally {
        await client.close();
      }
    } finally {
      for (const server of servers) await server.stop();
    }
  });
});

test("CoreClient does not replay a request the Core may have received", async () => {
  await withStateDir(async (stateDir, paths) => {
    let handled = 0;
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      if (body.method === CORE_METHODS.info) {
        return new Response(
          JSON.stringify(coreResult(body.id, EXPECTED_INFO)),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (body.method === CORE_METHODS.health) {
        return new Response(
          JSON.stringify(
            coreResult(body.id, {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            }),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      handled++;
      return new Response("<html>gateway error</html>", { status: 502 });
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        await client.discover();
        // A response that never made it back is uncertain: it must fail once
        // instead of being replayed against the endpoint.
        await assertRejects(
          () => client.call("mcp.call"),
          CoreClientProtocolError,
        );
        assertEquals(handled, 1);
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient drops the cached endpoint when a Core vanishes mid-request", async () => {
  await withStateDir(async (stateDir, paths) => {
    const vanishing = await startVanishingCore();
    const replacement = await startCoreProbe();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, vanishing.address.port, { id: "vanishing" }),
      );
      const client = new CoreClient(
        clientOptions(stateDir, { takeoverWaitMs: 500 }),
      );
      try {
        assertEquals((await client.discover()).status, "ready");

        // The Core disappears with this request in flight. Its outcome is
        // uncertain, so the request fails once and is never replayed.
        await assertRejects(
          () => client.call("session.create", {}),
          CoreClientTransportError,
        );
        assertEquals(vanishing.dropped(), 1);

        // The replacement is already listening on another port while the old
        // endpoint still accepts connections, so only a dropped cache can
        // reach it: a stale endpoint would answer again and drop again.
        await writeRegistration(
          paths,
          registration(stateDir, replacement.address.port, {
            id: "replacement",
          }),
        );
        assertEquals(await client.call("session.create", {}), {
          healthy: true,
          version: TEST_VERSION,
          protocolVersion: TEST_PROTOCOL_VERSION,
        });
        assertEquals(vanishing.dropped(), 1);
      } finally {
        await client.close();
      }
    } finally {
      await vanishing.stop();
      await replacement.stop();
    }
  });
});

/**
 * A Core whose `session.open` restores residency, standing in for the Core
 * Runtime Host after a restart: session-scoped calls first fail with the
 * not-resident code and only succeed once the session has been re-opened.
 */
async function startRestartingCoreProbe(
  resident: Set<string> | "session.open never restores",
): Promise<CoreServerHandle> {
  let resolveAddress!: (address: NetAddr) => void;
  const addressReady = new Promise<NetAddr>((resolve) => {
    resolveAddress = resolve;
  });
  const server = runtime.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => resolveAddress(address as NetAddr),
    },
    async (request) => {
      const message = (await request.json()) as {
        id?: unknown;
        method?: unknown;
        params?: { sessionId?: unknown };
      };
      const id = message.id ?? null;
      const sessionId = message.params?.sessionId;
      if (message.method === CORE_METHODS.info) {
        return new Response(JSON.stringify(coreResult(id, EXPECTED_INFO)), {
          headers: { "content-type": "application/json" },
        });
      }
      if (message.method === CORE_METHODS.health) {
        return new Response(
          JSON.stringify(
            coreResult(id, {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            }),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (message.method === CORE_RUNTIME_METHODS.sessionOpen) {
        // Re-opening is what makes a persisted session resident again.
        if (
          resident !== "session.open never restores" &&
          typeof sessionId === "string"
        ) {
          resident.add(sessionId);
        }
        return new Response(JSON.stringify(coreResult(id, { sessionId })), {
          headers: { "content-type": "application/json" },
        });
      }
      if (
        typeof sessionId === "string" &&
        (resident === "session.open never restores" || !resident.has(sessionId))
      ) {
        return new Response(
          JSON.stringify(
            coreError(
              id,
              CORE_ERROR_SESSION_NOT_RESIDENT,
              `session not found: ${sessionId}`,
              { sessionId },
            ),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(coreResult(id, { ok: true })), {
        headers: { "content-type": "application/json" },
      });
    },
  );
  const address = await addressReady;
  return {
    address,
    url: `http://127.0.0.1:${address.port}`,
    stop: async () => {
      await server.shutdown();
      await server.finished;
    },
  };
}

test("CoreClient re-opens a session the Core restarted and replays the request", async () => {
  await withStateDir(async (stateDir, paths) => {
    const resident = new Set<string>();
    const handle = await startRestartingCoreProbe(resident);
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, { id: "restarted" }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        // The client holds an ID the serving Core has never made resident,
        // which is exactly its state after the Core restarted underneath it.
        assertEquals(
          await client.call("session.prompt", {
            sessionId: "session-before-restart",
            text: "hello",
          }),
          { ok: true },
        );
        assertEquals(
          resident.has("session-before-restart"),
          true,
          "the client must re-open the session before replaying",
        );
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient re-opens a not-resident session only once per call", async () => {
  await withStateDir(async (stateDir, paths) => {
    // A Core that keeps reporting the session as not resident even after the
    // client re-opened it. The replay must be bounded, not a loop.
    const handle = await startRestartingCoreProbe(
      "session.open never restores",
    );
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port, { id: "stubborn" }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        await assertRejects(
          () =>
            client.call("session.prompt", {
              sessionId: "session-before-restart",
              text: "hello",
            }),
          CoreClientRpcError,
        );
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient does not replay a request that failed for another reason", async () => {
  await withStateDir(async (stateDir, paths) => {
    let handled = 0;
    const handle = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id: string | number | null;
        method: string;
      };
      if (
        body.method === CORE_METHODS.info ||
        body.method === CORE_METHODS.health
      ) {
        handled++;
        return new Response(
          JSON.stringify(
            coreResult(
              body.id,
              body.method === CORE_METHODS.info
                ? EXPECTED_INFO
                : {
                    healthy: true,
                    version: TEST_VERSION,
                    protocolVersion: TEST_PROTOCOL_VERSION,
                  },
            ),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      handled++;
      return new Response(
        JSON.stringify(coreError(body.id, -32603, "session run is busy")),
        { headers: { "content-type": "application/json" } },
      );
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        await client.discover();
        const before = handled;
        await assertRejects(
          () => client.call("session.prompt", { sessionId: "s", text: "hi" }),
          CoreClientRpcError,
        );
        // Only the failed request: no re-open was attempted for an ordinary
        // Core error.
        assertEquals(handled, before + 1);
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient reaches an authenticated event socket with a ticket", async () => {
  // The event socket cannot carry the Bearer header, so the client exchanges the
  // password once over `/rpc` for a one-time ticket and presents it on the
  // upgrade (proposal §12.3 finding 2). This is what makes `core.auth=true`
  // usable for the TUI, the CLI, and the WebUI alike.
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer(TEST_VERSION, TEST_PROTOCOL_VERSION, {
      auth: true,
      passwords: ["event-secret"],
    });
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(
        clientOptions(stateDir, {
          password: "event-secret",
          config: config({ auth: true, passwords: ["event-secret"] }),
        }),
      );
      try {
        const events = await client.connectEvents();
        assertEquals(events.connected, true);
        const clients = await client.call<{
          clients: Array<{ clientId: string }>;
        }>(CORE_METHODS.clientsList);
        // The ticket is minted for this client's own identity, so the socket and
        // the RPC channel are one Core client rather than two (finding 3).
        assertEquals(
          clients.clients.filter((entry) => entry.clientId.length > 0).length,
          1,
          JSON.stringify(clients),
        );
        await events.close();
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient still dials an unauthenticated event socket without a ticket", async () => {
  // The ticket is only an alternative to a header the transport cannot carry.
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        const events = await client.connectEvents();
        assertEquals(events.connected, true);
        await events.close();
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient lists live event connections through core.clients.list", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startServer();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, handle.address.port),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        const events = await client.connectEvents();
        const clients = await client.call<{
          clients: Array<{ clientId: string }>;
        }>(CORE_METHODS.clientsList);
        assert(
          clients.clients.some((client) => client.clientId.length > 0),
          JSON.stringify(clients),
        );
        await events.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const afterClose = await client.call<{ clients: unknown[] }>(
          CORE_METHODS.clientsList,
        );
        assertEquals(afterClose.clients.length, 0);
      } finally {
        await client.close();
      }
    } finally {
      await handle.stop();
    }
  });
});

test("CoreClient event sockets survive a Core restart onto a new endpoint", async () => {
  await withStateDir(async (stateDir, paths) => {
    const servers: CoreServerHandle[] = [];
    try {
      const first = await startCoreProbe();
      servers.push(first);
      await writeRegistration(
        paths,
        registration(stateDir, first.address.port, { id: "first" }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        const events = await client.connectEvents();
        assertEquals(events.connected, true);

        // `reconnect` re-resolves the registered endpoint instead of redialing
        // the URL from before the restart.
        await first.stop();
        const second = await startCoreProbe();
        servers.push(second);
        assert(second.address.port !== first.address.port);
        await writeRegistration(
          paths,
          registration(stateDir, second.address.port, { id: "second" }),
        );
        await events.reconnect();
        assertEquals(events.connected, true);

        // A deliberate reconnect is not a dropped connection: the replaced
        // socket closes asynchronously, after the replacement is already live,
        // and must not be reported as an outage.
        let dropped = 0;
        events.onClose(() => dropped++);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assertEquals(dropped, 0);
        assertEquals(events.connected, true);

        // The initial dial re-resolves too: the connection cached by the last
        // reconnect points at a Core that has just been replaced again.
        await second.stop();
        const third = await startCoreProbe();
        servers.push(third);
        assert(third.address.port !== second.address.port);
        setTimeout(() => {
          void writeRegistration(
            paths,
            registration(stateDir, third.address.port, { id: "third" }),
          );
        }, 30);
        const reopened = await client.connectEvents();
        assertEquals(reopened.connected, true);
        await reopened.close();
        await events.close();
      } finally {
        await client.close();
      }
    } finally {
      for (const server of servers) await server.stop();
    }
  });
});

test("CoreClient bounds an event socket that never completes its handshake", async () => {
  await withStateDir(async (stateDir, paths) => {
    const held: Array<{ destroy(): void }> = [];
    const server = createServer((request, response) => {
      if (request.url !== "/rpc") {
        response.statusCode = 404;
        response.end("not found");
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: unknown;
        };
        const result =
          body.method === CORE_METHODS.info
            ? EXPECTED_INFO
            : {
                healthy: true,
                version: TEST_VERSION,
                protocolVersion: TEST_PROTOCOL_VERSION,
              };
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(coreResult(body.id ?? null, result)));
      });
    });
    // Accept the upgrade but never answer the handshake: this is what wedged
    // `connectEvents()` in the TUI before the dial gained a bounded timeout.
    server.on("upgrade", (_request, socket) => {
      socket.on("error", () => {});
      held.push(socket);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP listener address");
    }
    try {
      await writeRegistration(paths, registration(stateDir, address.port));
      const client = new CoreClient(
        clientOptions(stateDir, {
          eventSocketOpenTimeoutMs: 80,
          takeoverWaitMs: 0,
        }),
      );
      try {
        const error = await assertRejects(
          () => client.connectEvents(),
          CoreClientTransportError,
        );
        assert(
          error.message.includes("timed out"),
          `unexpected timeout error: ${error.message}`,
        );
      } finally {
        await client.close();
      }
    } finally {
      for (const socket of held) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("CoreClient drops a cached endpoint that answers with a non-Core protocol", async () => {
  await withStateDir(async (stateDir, paths) => {
    const bad = await startProbe(async (request) => {
      const body = (await request.json()) as {
        id?: unknown;
        method?: unknown;
      };
      if (body.method === CORE_METHODS.info) {
        return new Response(
          JSON.stringify(coreResult(body.id ?? null, EXPECTED_INFO)),
          {
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (body.method === CORE_METHODS.health) {
        return new Response(
          JSON.stringify(
            coreResult(body.id ?? null, {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            }),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response("<html>not a Core</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const good = await startCoreProbe();
    try {
      await writeRegistration(
        paths,
        registration(stateDir, bad.address.port, { id: "bad" }),
      );
      const client = new CoreClient(clientOptions(stateDir));
      try {
        await client.discover();
        await assertRejects(
          () => client.call("session.create", {}),
          CoreClientProtocolError,
        );
        // The cached endpoint answered something that is not Core JSON-RPC, so
        // the next call must re-discover the replacement registration instead
        // of pinning to the stale port forever.
        await writeRegistration(
          paths,
          registration(stateDir, good.address.port, { id: "good" }),
        );
        assertEquals(await client.call("session.create", {}), {
          healthy: true,
          version: TEST_VERSION,
          protocolVersion: TEST_PROTOCOL_VERSION,
        });
      } finally {
        await client.close();
      }
    } finally {
      await bad.stop();
      await good.stop();
    }
  });
});
