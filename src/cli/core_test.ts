import { runtime as nodeRuntime } from "../platform/runtime.ts";
import type { Addr, HttpServer, NetAddr } from "../platform/runtime.ts";
import { assert, assertEquals, assertRejects } from "../compat/assert.ts";
import {
  type CoreCommandDependencies,
  type CoreCommandOptions,
  type CoreLifecycleClient,
  type CoreLifecycleDependencies,
  type CorePairOptions,
  type CoreStopClient,
  type CoreStopDependencies,
  type CoreStopRegistryLike,
  launchCoreCommand,
  pairCoreCommand,
  restartCoreCommand,
  runCoreCommand,
  startCoreCommand,
  statusCoreCommand,
  stopCoreCommand,
} from "./core.ts";
import { defaultSettings, type Settings } from "../config/mod.ts";
import { type ResolvedCoreConfig } from "../core/config.ts";
import {
  CoreAuthenticationError,
  CoreClientRpcError,
  type CoreDiscoveryResult,
  CoreIncompatibleError,
} from "../core/client.ts";
import { CorePaths } from "../core/paths.ts";
import { type CoreRegistration, CoreRegistry } from "../core/registry.ts";
import { CORE_METHODS, type CoreShutdownResult } from "../core/protocol.ts";
import { type CoreRuntimeHost } from "../core/runtime.ts";
import { type CoreLockInspection } from "../core/lock.ts";
import {
  CoreServer,
  type CoreServerHandle,
  CoreServerStartError,
} from "../core/server.ts";
import { CORE_PROTOCOL_VERSION } from "../core/server.ts";
import { current as currentVersion } from "../version/version.ts";
import { test } from "#testing";

const TEST_VERSION = "0.1.0-core-command-test";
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

function settingsWithCore(core: ResolvedCoreConfig): Settings {
  return {
    ...defaultSettings(),
    core: { ...core },
  } as Settings;
}

function options(
  overrides: Partial<CoreCommandOptions> = {},
): CoreCommandOptions {
  return {
    config: config(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    ...overrides,
  };
}

function registration(
  port: number,
  overrides: Partial<CoreRegistration> = {},
): CoreRegistration {
  return {
    id: "existing-core",
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    pid: nodeRuntime.pid,
    host: "127.0.0.1",
    port,
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function withStateDir(
  test: (stateDir: string, paths: CorePaths) => Promise<void>,
): Promise<void> {
  const stateDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-command-",
  });
  let testFailed = false;
  let testError: unknown;
  let cleanupError: unknown;
  try {
    await test(stateDir, CorePaths.fromStateDir(stateDir));
  } catch (error) {
    testFailed = true;
    testError = error;
  } finally {
    try {
      await nodeRuntime.remove(stateDir, { recursive: true });
    } catch (error) {
      if (!(error instanceof nodeRuntime.errors.NotFound)) cleanupError = error;
    }
  }
  if (testFailed) throw testError;
  if (cleanupError !== undefined) throw cleanupError;
}

async function waitForRegistration(
  paths: CorePaths,
  predicate: (registration: CoreRegistration) => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const registration = await new CoreRegistry(paths).read();
    if (registration !== undefined && predicate(registration)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for Core registration");
}

async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function fakeServerHandle(
  port: number,
  stop: () => Promise<void> = () => Promise.resolve(),
): CoreServerHandle {
  return {
    address: {
      transport: "tcp",
      hostname: "127.0.0.1",
      port,
    },
    url: `http://127.0.0.1:${port}`,
    stop,
  };
}

test("root command registers core while serve and a2a remain absent", async () => {
  const { createRootCommand } = await import("./command.ts");
  const root = createRootCommand(TEST_VERSION);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const names = (root as any)
    .getCommands()
    .map((command: any) => command.getName());
  assert(names.includes("core"));
  assertEquals(names.includes("serve"), false);
  assertEquals(names.includes("a2a"), false);
});

test("explicit Core command version wins over a launcher pin", async () => {
  const previous = nodeRuntime.env.get("OPENSAC_CORE_VERSION");
  nodeRuntime.env.set("OPENSAC_CORE_VERSION", "ambient-launcher-pin");
  try {
    await withStateDir(async (stateDir, paths) => {
      const handle = await startCoreCommand(options({ stateDir }));
      try {
        await waitForRegistration(
          paths,
          (registration) => registration.port > 0,
        );
        const registration = await new CoreRegistry(paths).read();
        assertEquals(registration?.version, TEST_VERSION);
      } finally {
        await handle.stop();
      }
    });
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_CORE_VERSION");
    else nodeRuntime.env.set("OPENSAC_CORE_VERSION", previous);
  }
});

test("Core command uses the launcher pin when no explicit version is supplied", async () => {
  const previous = nodeRuntime.env.get("OPENSAC_CORE_VERSION");
  nodeRuntime.env.set("OPENSAC_CORE_VERSION", "ambient-launcher-pin");
  try {
    await withStateDir(async (stateDir, paths) => {
      const handle = await startCoreCommand({ config: config(), stateDir });
      try {
        await waitForRegistration(
          paths,
          (registration) => registration.port > 0,
        );
        const registration = await new CoreRegistry(paths).read();
        assertEquals(registration?.version, "ambient-launcher-pin");
      } finally {
        await handle.stop();
      }
    });
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_CORE_VERSION");
    else nodeRuntime.env.set("OPENSAC_CORE_VERSION", previous);
  }
});

test("runCoreCommand starts, registers, and awaits complete cleanup", async () => {
  await withStateDir(async (stateDir, paths) => {
    let signalHandler: (() => void) | undefined;
    let stopped = false;
    const lifecycle = runCoreCommand(options({ stateDir }), {
      addSignalListener: (_signal, handler) => {
        signalHandler ??= handler;
      },
      removeSignalListener: () => {},
    });
    void lifecycle.catch(() => undefined);

    try {
      await waitForRegistration(paths, (registration) => registration.port > 0);
      const registration = await new CoreRegistry(paths).read();
      assert(registration !== undefined);
      assertEquals(registration?.version, TEST_VERSION);
      assertEquals(registration?.protocolVersion, TEST_PROTOCOL_VERSION);
      assertEquals(registration?.host, "127.0.0.1");
      assertEquals(registration?.pid, nodeRuntime.pid);
      assertEquals(
        (
          await (
            await fetch(
              new URL(
                "/health",
                `http://${registration?.host}:${registration?.port}`,
              ),
            )
          ).json()
        ).healthy,
        true,
      );

      assert(signalHandler !== undefined);
      signalHandler();
      stopped = true;
      assertEquals(await lifecycle, 0);
      assertEquals(await new CoreRegistry(paths).read(), undefined);
      try {
        await nodeRuntime.lstat(paths.lockFile);
        throw new Error("Core lock was not removed");
      } catch (error) {
        if (!(error instanceof nodeRuntime.errors.NotFound)) throw error;
      }
    } finally {
      if (!stopped) signalHandler?.();
      await lifecycle.catch(() => undefined);
    }
  });
});

test("runCoreCommand treats a post-registration abort as normal shutdown", async () => {
  await withStateDir(async (stateDir, paths) => {
    const realRegistry = new CoreRegistry(paths);
    let signalHandler: (() => void) | undefined;
    let abortTriggered = false;
    const lifecycle = runCoreCommand(options({ stateDir }), {
      registry: () => ({
        write: async (value: CoreRegistration, signal?: AbortSignal) => {
          await realRegistry.write(value, signal);
          abortTriggered = true;
          if (signalHandler === undefined) {
            throw new Error("signal handler was not installed");
          }
          signalHandler();
        },
        remove: (id: string, signal?: AbortSignal) =>
          realRegistry.remove(id, signal),
      }),
      addSignalListener: (_signal, handler) => {
        signalHandler ??= handler;
      },
      removeSignalListener: () => {},
    });

    try {
      assertEquals(await lifecycle, 0);
      assertEquals(abortTriggered, true);
      assertEquals(await realRegistry.read(), undefined);
      await assertRejects(
        () => nodeRuntime.lstat(paths.lockFile),
        nodeRuntime.errors.NotFound,
      );
    } finally {
      signalHandler?.();
      await lifecycle.catch(() => undefined);
    }
  });
});

test("lazy production Core host exposes the production extension handler", async () => {
  await withStateDir(async (stateDir) => {
    let runtime: CoreRuntimeHost | undefined;
    const handle = await startCoreCommand(options({ stateDir }), {
      createServer: (serverOptions) => {
        runtime = serverOptions.runtime;
        return new CoreServer(serverOptions);
      },
    });
    try {
      assert(runtime?.extension !== undefined);
    } finally {
      await handle.stop();
      await handle.done;
    }
  });
});

test("startCoreCommand stop is idempotent and done waits for cleanup", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startCoreCommand(options({ stateDir }));
    try {
      let doneSettled = false;
      void handle.done.then(() => {
        doneSettled = true;
      });
      assertEquals(doneSettled, false);
      assertEquals(
        ((await new CoreRegistry(paths).read())?.port ?? 0) > 0,
        true,
      );

      await handle.stop();
      await handle.stop();
      assertEquals(await handle.done, 0);
      assertEquals(await new CoreRegistry(paths).read(), undefined);
      try {
        await nodeRuntime.lstat(paths.lockFile);
        throw new Error("Core lock was not removed");
      } catch (error) {
        if (!(error instanceof nodeRuntime.errors.NotFound)) throw error;
      }
    } finally {
      await handle.stop().catch(() => undefined);
      await handle.done;
    }
  });
});

test("Core stop releases the lock before removing its registration", async () => {
  await withStateDir(async (stateDir) => {
    const order: string[] = [];
    const handle = await startCoreCommand(options({ stateDir }), {
      acquireLock: () => ({
        release: () => {
          order.push("lock");
        },
      }),
      registry: {
        write: () => {},
        remove: () => {
          order.push("registration");
        },
      },
      server: {
        start: () => fakeServerHandle(4310),
      },
    });
    try {
      await handle.stop();
      await handle.done;
    } finally {
      await handle.stop().catch(() => undefined);
      await handle.done;
    }
    // A restart launches its replacement as soon as the registration is gone;
    // the lock must already be free or the replacement can lose the race.
    assertEquals(order, ["lock", "registration"]);
  });
});

test("Core command performs one server, registration, and lock cleanup", async () => {
  await withStateDir(async (stateDir) => {
    let acquired = 0;
    let released = 0;
    let writes = 0;
    let removes = 0;
    let serverStops = 0;
    const fakeHandle = {
      address: {
        transport: "tcp" as const,
        hostname: "127.0.0.1",
        port: 4310,
      },
      url: "http://127.0.0.1:4310",
      stop: () => {
        serverStops++;
        return Promise.resolve();
      },
    };
    const handle = await startCoreCommand(options({ stateDir }), {
      acquireLock: () => {
        acquired++;
        return {
          release: () => {
            released++;
          },
        };
      },
      registry: {
        write: () => {
          writes++;
        },
        remove: () => {
          removes++;
        },
      },
      server: {
        start: () => fakeHandle,
      },
    });

    await Promise.all([handle.stop(), handle.stop()]);
    assertEquals(acquired, 1);
    assertEquals(writes, 1);
    assertEquals(serverStops, 1);
    assertEquals(removes, 1);
    assertEquals(released, 1);
    assertEquals(await handle.done, 0);
  });
});

test("Core command loads settings and writes the configured port", async () => {
  await withStateDir(async (stateDir, paths) => {
    let loadCalls = 0;
    const handle = await startCoreCommand(
      {
        stateDir,
        version: TEST_VERSION,
        protocolVersion: TEST_PROTOCOL_VERSION,
      },
      {
        loadSettings: () => {
          loadCalls++;
          return settingsWithCore(config({ host: "127.0.0.1", port: 0 }));
        },
      },
    );
    try {
      assertEquals(loadCalls, 1);
      assertEquals(
        ((await new CoreRegistry(paths).read())?.port ?? 0) > 0,
        true,
      );
      assertEquals(handle.url.startsWith("http://127.0.0.1:"), true);
    } finally {
      await handle.stop();
      await handle.done;
    }
  });
});

test("Core command rejects auth without a password before acquiring resources", async () => {
  await withStateDir(async (stateDir, paths) => {
    await assertRejects(
      () =>
        startCoreCommand(
          options({ stateDir, config: config({ auth: true, passwords: [] }) }),
        ),
      Error,
      "password",
    );
    try {
      await nodeRuntime.lstat(paths.lockFile);
      throw new Error("Core lock was unexpectedly acquired");
    } catch (error) {
      if (!(error instanceof nodeRuntime.errors.NotFound)) throw error;
    }
  });
});

test("Core command reports a fixed-port conflict and releases its lock", async () => {
  const stateDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-port-conflict-",
  });
  let conflictingServer: HttpServer | undefined;
  try {
    let resolveAddress!: (address: Addr) => void;
    const addressReady = new Promise<Addr>((resolve) => {
      resolveAddress = resolve;
    });
    conflictingServer = nodeRuntime.serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        onListen: (address) => resolveAddress(address),
      },
      () => new Response("conflict"),
    );
    const address = (await addressReady) as NetAddr;

    const paths = CorePaths.fromStateDir(stateDir);
    await assertRejects(
      () =>
        startCoreCommand(
          options({ stateDir, config: config({ port: address.port }) }),
        ),
      Error,
      String(address.port),
    );
    try {
      await nodeRuntime.lstat(paths.lockFile);
      throw new Error("Core lock was not released after port conflict");
    } catch (error) {
      if (!(error instanceof nodeRuntime.errors.NotFound)) throw error;
    }
  } finally {
    await conflictingServer?.shutdown();
    if (conflictingServer !== undefined) await conflictingServer.finished;
    await nodeRuntime.remove(stateDir, { recursive: true });
  }
});

test("Core command dependency failure is surfaced to the caller", async () => {
  await withStateDir(async (stateDir) => {
    const error = new Error("injected Core lock failure");
    await assertRejects(
      () =>
        startCoreCommand(options({ stateDir }), {
          acquireLock: () => Promise.reject(error),
        } satisfies Partial<CoreCommandDependencies>),
      Error,
      "injected Core lock failure",
    );
  });
});

test("stop retains ownership when server shutdown is uncertain", async () => {
  await withStateDir(async (stateDir) => {
    const shutdownError = new Error("listener shutdown failed");
    let removes = 0;
    let releases = 0;
    const handle = await startCoreCommand(options({ stateDir }), {
      acquireLock: () => ({
        release: () => {
          releases++;
        },
      }),
      registry: {
        write: () => {},
        remove: () => {
          removes++;
        },
      },
      server: {
        start: () =>
          fakeServerHandle(4310, () => Promise.reject(shutdownError)),
      },
    });

    const error = await assertRejects(() => handle.stop(), AggregateError);
    assert(error instanceof AggregateError);
    assert(error.errors.includes(shutdownError));
    assertEquals(await handle.done, 1);
    assertEquals(removes, 0);
    assertEquals(releases, 0);
  });
});

test("stop aggregates lock release failures after clean server cleanup", async () => {
  await withStateDir(async (stateDir) => {
    const releaseError = new Error("lock release failed");
    let removes = 0;
    let releases = 0;
    const handle = await startCoreCommand(options({ stateDir }), {
      acquireLock: () => ({
        release: () => {
          releases++;
          return Promise.reject(releaseError);
        },
      }),
      registry: {
        write: () => {},
        remove: () => {
          removes++;
        },
      },
      server: {
        start: () => fakeServerHandle(4310),
      },
    });

    const error = await assertRejects(() => handle.stop(), AggregateError);
    assert(error instanceof AggregateError);
    assert(error.errors.includes(releaseError));
    assertEquals(await handle.done, 1);
    assertEquals(removes, 1);
    assertEquals(releases, 1);
  });
});

test("startup cleanup retains the lock when server shutdown fails", async () => {
  await withStateDir(async (stateDir) => {
    const writeError = new Error("registration write failed");
    const shutdownError = new Error("server shutdown failed");
    let releases = 0;
    const error = await assertRejects(
      () =>
        startCoreCommand(options({ stateDir }), {
          acquireLock: () => ({
            release: () => {
              releases++;
            },
          }),
          registry: {
            write: () => Promise.reject(writeError),
            remove: () => {},
          },
          server: {
            start: () =>
              fakeServerHandle(4310, () => Promise.reject(shutdownError)),
          },
        }),
      AggregateError,
    );
    assert(error instanceof AggregateError);
    assert(error.errors.includes(writeError));
    assert(error.errors.includes(shutdownError));
    assertEquals(releases, 0);
  });
});

test("partial CoreServer start cleanup failure retains the lock", async () => {
  await withStateDir(async (stateDir, paths) => {
    const cleanupError = new Error("partial listener cleanup failed");
    let partialListener: HttpServer | undefined;

    try {
      let resolveAddress!: (address: Addr) => void;
      const addressReady = new Promise<Addr>((resolve) => {
        resolveAddress = resolve;
      });
      const error = await assertRejects(
        () =>
          startCoreCommand(options({ stateDir }), {
            server: {
              start: async () => {
                partialListener = nodeRuntime.serve(
                  {
                    hostname: "127.0.0.1",
                    port: 0,
                    onListen: (address) => resolveAddress(address),
                  },
                  () => new Response("partial"),
                );
                await addressReady;
                throw new CoreServerStartError(
                  "partial listener startup failed",
                  { cleanupError },
                );
              },
            },
          }),
        AggregateError,
      );
      assert(error instanceof AggregateError);
      assert(error.errors.includes(cleanupError));
      assertEquals((await nodeRuntime.lstat(paths.lockFile)).isDirectory, true);
      assertEquals(await new CoreRegistry(paths).read(), undefined);
    } finally {
      await partialListener?.shutdown();
      if (partialListener !== undefined) await partialListener.finished;
    }
  });
});

test("registration write failure releases ownership after server stops", async () => {
  await withStateDir(async (stateDir) => {
    const writeError = new Error("registration write failed");
    let removes = 0;
    let releases = 0;
    const error = await assertRejects(
      () =>
        startCoreCommand(options({ stateDir }), {
          acquireLock: () => ({
            release: () => {
              releases++;
            },
          }),
          registry: {
            write: () => Promise.reject(writeError),
            remove: () => {
              removes++;
            },
          },
          server: {
            start: () => fakeServerHandle(4310),
          },
        }),
      Error,
      "registration write failed",
    );
    assertEquals(error, writeError);
    assertEquals(removes, 1);
    assertEquals(releases, 1);
  });
});

test("runCoreCommand aborts a blocked startup and removes listeners", async () => {
  await withStateDir(async (stateDir) => {
    let signalHandler: (() => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    let removedSignals = 0;
    const lifecycle = runCoreCommand(options({ stateDir }), {
      acquireLock: (_paths, signal?: AbortSignal) => {
        receivedSignal = signal;
        if (signal === undefined) {
          return Promise.reject(new Error("startup signal was not propagated"));
        }
        return new Promise((_resolve, reject) => {
          const abort = () =>
            reject(new DOMException("startup aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      },
      addSignalListener: (_signal, handler) => {
        signalHandler ??= handler;
      },
      removeSignalListener: () => {
        removedSignals++;
      },
    });
    void lifecycle.catch(() => undefined);

    try {
      await waitFor(
        () => receivedSignal !== undefined,
        "the startup dependency to receive a signal",
      );
      assert(signalHandler !== undefined);
      signalHandler();
      assertEquals(await lifecycle, 1);
      assertEquals(receivedSignal?.aborted, true);
      assertEquals(removedSignals, 2);
    } finally {
      if (receivedSignal !== undefined && !receivedSignal.aborted) {
        signalHandler?.();
      }
      await lifecycle.catch(() => undefined);
    }
  });
});

test("startCoreCommand reuses a compatible healthy registration", async () => {
  await withStateDir(async (stateDir, paths) => {
    const existing = await new CoreServer({
      config: config(),
      version: TEST_VERSION,
      protocolVersion: TEST_PROTOCOL_VERSION,
    }).start();
    await new CoreRegistry(paths).write(
      registration(existing.address.port, { pid: 999_999_99 }),
    );
    let serverStarts = 0;
    let writes = 0;
    let removes = 0;
    let releases = 0;

    try {
      const handle = await startCoreCommand(options({ stateDir }), {
        acquireLock: () => ({
          release: () => {
            releases++;
          },
        }),
        registry: {
          write: () => {
            writes++;
          },
          remove: () => {
            removes++;
          },
        },
        server: {
          start: () => {
            serverStarts++;
            return fakeServerHandle(4999);
          },
        },
      });

      assertEquals(handle.url, existing.url);
      assertEquals(serverStarts, 0);
      assertEquals(writes, 0);
      await handle.stop();
      assertEquals(removes, 0);
      assertEquals(releases, 1);
      assertEquals(
        (await (await fetch(new URL("/health", existing.url))).json()).healthy,
        true,
      );
    } finally {
      await existing.stop();
    }
  });
});

test("a replaced registration is not accepted as the current Core", async () => {
  await withStateDir(async (stateDir, paths) => {
    const original = registration(4310);
    const replacement = registration(4310, { id: "replacement-core" });
    await new CoreRegistry(paths).write(original);
    await new CoreRegistry(paths).write(replacement);
    let serverStarts = 0;
    let releases = 0;

    await assertRejects(
      () =>
        startCoreCommand(options({ stateDir }), {
          acquireLock: () => ({
            release: () => {
              releases++;
            },
          }),
          discoverCore: () => ({
            status: "ready",
            registration: original,
            info: {
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
              coreProtocolVersion: CORE_PROTOCOL_VERSION,
              features: [],
            },
            health: {
              healthy: true,
              version: TEST_VERSION,
              protocolVersion: TEST_PROTOCOL_VERSION,
            },
            url: "http://127.0.0.1:4310",
          }),
          registry: {
            write: () => {},
            remove: () => {},
          },
          server: {
            start: () => {
              serverStarts++;
              return fakeServerHandle(4310);
            },
          },
        }),
      Error,
      "changed during discovery",
    );
    assertEquals(serverStarts, 0);
    assertEquals(releases, 1);
  });
});

test("a version-mismatched registered Core is not reused or overwritten", async () => {
  await withStateDir(async (stateDir, paths) => {
    let probe: HttpServer | undefined;
    try {
      let resolveAddress!: (address: Addr) => void;
      const addressReady = new Promise<Addr>((resolve) => {
        resolveAddress = resolve;
      });
      probe = nodeRuntime.serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          onListen: (address) => resolveAddress(address),
        },
        async (request) => {
          if (new URL(request.url).pathname === "/health") {
            return new Response(JSON.stringify({ healthy: true }), {
              headers: { "content-type": "application/json" },
            });
          }
          const body = (await request.json()) as {
            id: string | number | null;
            method: string;
          };
          const result =
            body.method === CORE_METHODS.info
              ? {
                  version: "wrong-version",
                  protocolVersion: TEST_PROTOCOL_VERSION,
                  coreProtocolVersion: CORE_PROTOCOL_VERSION,
                  features: [],
                }
              : {
                  healthy: true,
                  version: TEST_VERSION,
                  protocolVersion: TEST_PROTOCOL_VERSION,
                };
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
            { headers: { "content-type": "application/json" } },
          );
        },
      );
      const address = (await addressReady) as NetAddr;
      await new CoreRegistry(paths).write(registration(address.port));
      let serverStarts = 0;
      let writes = 0;
      let releases = 0;

      await assertRejects(
        () =>
          startCoreCommand(
            options({ stateDir, config: config({ port: address.port }) }),
            {
              acquireLock: () => ({
                release: () => {
                  releases++;
                },
              }),
              registry: {
                write: () => {
                  writes++;
                },
                remove: () => {},
              },
              server: {
                start: () => {
                  serverStarts++;
                  return fakeServerHandle(4999);
                },
              },
            },
          ),
        Error,
        "incompatible",
      );
      assertEquals(serverStarts, 0);
      assertEquals(writes, 0);
      assertEquals(releases, 1);
    } finally {
      await probe?.shutdown();
      if (probe !== undefined) await probe.finished;
    }
  });
});

test("fixed-port classification ignores a healthy Core on another port", async () => {
  await withStateDir(async (stateDir, paths) => {
    const configuredPort = 4311;
    const healthyPort = 4312;
    const healthyRegistration = registration(healthyPort);
    await new CoreRegistry(paths).write(healthyRegistration);
    let discoveryCalls = 0;
    let serverStarts = 0;
    let releases = 0;

    const error = await assertRejects(
      () =>
        startCoreCommand(
          options({ stateDir, config: config({ port: configuredPort }) }),
          {
            acquireLock: () => ({
              release: () => {
                releases++;
              },
            }),
            discoverCore: () => {
              discoveryCalls++;
              if (discoveryCalls === 1) {
                return {
                  status: "stale",
                  registration: healthyRegistration,
                  reason: "startup discovery raced registration",
                };
              }
              return {
                status: "ready",
                registration: healthyRegistration,
                info: {
                  version: TEST_VERSION,
                  protocolVersion: TEST_PROTOCOL_VERSION,
                  coreProtocolVersion: CORE_PROTOCOL_VERSION,
                  features: [],
                },
                health: {
                  healthy: true,
                  version: TEST_VERSION,
                  protocolVersion: TEST_PROTOCOL_VERSION,
                },
                url: `http://127.0.0.1:${healthyPort}`,
              };
            },
            registry: {
              write: () => {},
              remove: () => {},
            },
            server: {
              start: () => {
                serverStarts++;
                throw new nodeRuntime.errors.AddrInUse();
              },
            },
          },
        ),
      Error,
    );
    assertEquals(error.message.includes("healthy registered Core"), false);
    assertEquals(error.message.includes("unrelated process"), true);
    assertEquals(discoveryCalls, 2);
    assertEquals(serverStarts, 1);
    assertEquals(releases, 1);
  });
});

test("fixed-port classification rejects redirects as unrelated", async () => {
  await withStateDir(async (stateDir, paths) => {
    let probe: HttpServer | undefined;
    try {
      let resolveAddress!: (address: Addr) => void;
      const addressReady = new Promise<Addr>((resolve) => {
        resolveAddress = resolve;
      });
      probe = nodeRuntime.serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          onListen: (address) => resolveAddress(address),
        },
        (request) => {
          if (new URL(request.url).pathname === "/health") {
            return new Response(JSON.stringify({ healthy: true }), {
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:1/redirected" },
          });
        },
      );
      const address = (await addressReady) as NetAddr;
      await new CoreRegistry(paths).write(registration(address.port));

      const error = await assertRejects(
        () =>
          startCoreCommand(
            options({ stateDir, config: config({ port: address.port }) }),
          ),
        Error,
      );
      assertEquals(error.message.includes("healthy registered Core"), false);
      assertEquals(error.message.includes("unrelated process"), true);
    } finally {
      await probe?.shutdown();
      if (probe !== undefined) await probe.finished;
    }
  });
});

test("fixed-port classification names a Core from another state directory", async () => {
  await withStateDir(async (stateDir) => {
    const configuredPort = 4313;
    // The default Core port is fixed, so this is what a second `OPENSAC_DIR`
    // hits while the first directory's Core is alive: the message has to name
    // the real tenant and carry the repair, not send the user after a foreign
    // binary.
    let probed = "";
    const error = await assertRejects(
      () =>
        startCoreCommand(
          options({ stateDir, config: config({ port: configuredPort }) }),
          {
            acquireLock: () => ({ release: () => {} }),
            registry: { write: () => {}, remove: () => {} },
            server: {
              start: () => {
                throw new nodeRuntime.errors.AddrInUse();
              },
            },
            probeCoreHealthEndpoint: async (url) => {
              probed = url;
              return true;
            },
          },
        ),
      Error,
    );
    assertEquals(probed, `http://127.0.0.1:${configuredPort}`);
    assert(
      error.message.includes("another OpenSAC Core"),
      `unexpected message: ${error.message}`,
    );
    assert(
      error.message.includes("core.port"),
      `message lacks the repair: ${error.message}`,
    );
    assertEquals(error.message.includes("unrelated process"), false);
  });
});

test("fixed-port classification keeps unrelated for an answering endpoint we already registered", async () => {
  await withStateDir(async (stateDir, paths) => {
    const configuredPort = 4314;
    // A registration for this endpoint is ours to explain: whatever answers is
    // our own stale/broken Core, so the foreign-Core wording must not appear
    // and the health probe must never run.
    await new CoreRegistry(paths).write(registration(configuredPort));
    let probes = 0;
    const error = await assertRejects(
      () =>
        startCoreCommand(
          options({ stateDir, config: config({ port: configuredPort }) }),
          {
            acquireLock: () => ({ release: () => {} }),
            registry: { write: () => {}, remove: () => {} },
            server: {
              start: () => {
                throw new nodeRuntime.errors.AddrInUse();
              },
            },
            probeCoreHealthEndpoint: async () => {
              probes++;
              return true;
            },
          },
        ),
      Error,
    );
    assertEquals(probes, 0);
    assert(
      error.message.includes("unrelated process"),
      `unexpected message: ${error.message}`,
    );
  });
});

// Keep the imported production version visible in this focused suite: the
// command must use the same version source as the process entry point unless
// a test explicitly supplies a deterministic override.
test("Core command defaults use the process version source", () => {
  assert(currentVersion().trim().length > 0);
  assertEquals(CORE_PROTOCOL_VERSION, 1);
});

// ---------------------------------------------------------------------------
// `opensac core stop`
// ---------------------------------------------------------------------------

function stopOptions(
  overrides: Partial<
    CoreCommandOptions & { stopTimeoutMs: number; force?: boolean }
  > = {},
): CoreCommandOptions & { stopTimeoutMs?: number; force?: boolean } {
  return {
    config: config(),
    stateDir: "core-stop-test",
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    ...overrides,
  };
}

function stopDeps(init: {
  discovery: CoreDiscoveryResult;
  shutdown?: (
    signal?: AbortSignal,
    options?: { force?: boolean },
  ) => Promise<CoreShutdownResult>;
  registry?: CoreStopRegistryLike;
  kills?: Array<[number, string]>;
  wouldStopAncestor?: (pid: number) => boolean;
}): CoreStopDependencies {
  const kills = init.kills ?? [];
  return {
    createClient: (): CoreStopClient => ({
      discover: () => Promise.resolve(init.discovery),
      shutdown: init.shutdown ?? (() => Promise.resolve({ ok: true })),
      close: () => Promise.resolve(),
    }),
    registry: init.registry ?? {
      read: () => Promise.resolve(undefined),
      isCurrent: () => Promise.resolve(true),
    },
    kill: (pid, signalName) => {
      kills.push([pid, signalName]);
    },
    sleep: () => Promise.resolve(),
    ...(init.wouldStopAncestor === undefined
      ? {}
      : { wouldStopAncestor: init.wouldStopAncestor }),
  };
}

function readyDiscovery(reg: CoreRegistration): CoreDiscoveryResult {
  return {
    status: "ready",
    registration: reg,
    info: {
      version: TEST_VERSION,
      protocolVersion: TEST_PROTOCOL_VERSION,
      coreProtocolVersion: CORE_PROTOCOL_VERSION,
      features: [],
    },
    health: {
      healthy: true,
      version: TEST_VERSION,
      protocolVersion: TEST_PROTOCOL_VERSION,
    },
    url: "http://127.0.0.1:1",
  };
}

function incompatibleDiscovery(reg: CoreRegistration): CoreDiscoveryResult {
  return {
    status: "incompatible",
    registration: reg,
    expectedVersion: "9.9.9",
    expectedProtocolVersion: TEST_PROTOCOL_VERSION,
    error: new CoreIncompatibleError("version mismatch", {
      expectedVersion: "9.9.9",
      expectedProtocolVersion: TEST_PROTOCOL_VERSION,
    }),
  };
}

function methodNotFound(): CoreClientRpcError {
  return new CoreClientRpcError(
    { code: -32601, message: "Method not found" },
    1,
  );
}

async function deadPid(): Promise<number> {
  const child = new nodeRuntime.Command(nodeRuntime.execPath(), {
    args: ["--eval", ""],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  await child.status;
  return child.pid;
}

test("stopCoreCommand reports absent when no Core is registered", async () => {
  const outcome = await stopCoreCommand(
    stopOptions(),
    stopDeps({ discovery: { status: "missing" } }),
  );
  assertEquals(outcome, { status: "absent", exited: true, signalled: false });
});

test("stopCoreCommand reports absent for a stale registration whose process is gone", async () => {
  const reg = registration(4096, { pid: await deadPid() });
  const outcome = await stopCoreCommand(
    stopOptions(),
    stopDeps({
      discovery: {
        status: "stale",
        registration: reg,
        reason: "registered Core process is not running",
      },
    }),
  );
  assertEquals(outcome, { status: "absent", exited: true, signalled: false });
});

test("stopCoreCommand refuses to signal a stale Core it cannot verify", async () => {
  const kills: Array<[number, string]> = [];
  const reg = registration(4096, { pid: nodeRuntime.pid });
  await assertRejects(
    () =>
      stopCoreCommand(
        stopOptions(),
        stopDeps({
          discovery: {
            status: "stale",
            registration: reg,
            reason: "registered Core endpoint is unreachable",
          },
          kills,
        }),
      ),
    Error,
    "not answering",
  );
  assertEquals(kills, []);
});

test("stopCoreCommand refuses to signal a Core with foreign authentication", async () => {
  const kills: Array<[number, string]> = [];
  const reg = registration(4096, { pid: nodeRuntime.pid });
  await assertRejects(
    () =>
      stopCoreCommand(
        stopOptions(),
        stopDeps({
          discovery: {
            status: "unauthenticated",
            registration: reg,
            error: new CoreAuthenticationError(),
          },
          kills,
        }),
      ),
    Error,
    "different authentication",
  );
  assertEquals(kills, []);
});

test("stopCoreCommand stops a ready Core through core.shutdown", async () => {
  const kills: Array<[number, string]> = [];
  let shutdownCalls = 0;
  const reg = registration(4096, { pid: nodeRuntime.pid });
  const outcome = await stopCoreCommand(
    stopOptions(),
    stopDeps({
      discovery: readyDiscovery(reg),
      shutdown: () => {
        shutdownCalls++;
        return Promise.resolve({ ok: true });
      },
      kills,
      wouldStopAncestor: () => false,
    }),
  );
  assertEquals(outcome, { status: "stopped", exited: true, signalled: false });
  assertEquals(shutdownCalls, 1);
  assertEquals(kills, []);
});

test("stopCoreCommand refuses to stop the Core hosting this process", async () => {
  const kills: Array<[number, string]> = [];
  let shutdownCalls = 0;
  const reg = registration(4096, { pid: 4242 });
  const error = await assertRejects(
    () =>
      stopCoreCommand(
        stopOptions(),
        stopDeps({
          discovery: readyDiscovery(reg),
          shutdown: () => {
            shutdownCalls++;
            return Promise.resolve({ ok: true });
          },
          kills,
          wouldStopAncestor: (pid) => pid === 4242,
        }),
      ),
    Error,
    "hosting this process",
  );
  assert(error instanceof Error);
  assertEquals(shutdownCalls, 0);
  assertEquals(kills, []);
});

test("stopCoreCommand forwards force to core.shutdown", async () => {
  const reg = registration(4096, { pid: nodeRuntime.pid });
  let received: { force?: boolean } | undefined;
  const outcome = await stopCoreCommand(
    stopOptions({ force: true }),
    stopDeps({
      discovery: readyDiscovery(reg),
      shutdown: (_signal, options) => {
        received = options;
        return Promise.resolve({ ok: true });
      },
      wouldStopAncestor: () => false,
    }),
  );
  assertEquals(outcome, { status: "stopped", exited: true, signalled: false });
  assertEquals(received, { force: true });
});

test("stopCoreCommand reports a requested stop that is still exiting", async () => {
  const reg = registration(4096, { pid: nodeRuntime.pid });
  const outcome = await stopCoreCommand(
    stopOptions({ stopTimeoutMs: 0 }),
    stopDeps({
      discovery: readyDiscovery(reg),
      registry: {
        read: () => Promise.resolve(reg),
        isCurrent: () => Promise.resolve(true),
      },
    }),
  );
  assertEquals(outcome, { status: "stopped", exited: false, signalled: false });
});

test("stopCoreCommand signals an older Core that predates core.shutdown", async () => {
  const kills: Array<[number, string]> = [];
  const reg = registration(4096, { pid: nodeRuntime.pid });
  const outcome = await stopCoreCommand(
    stopOptions(),
    stopDeps({
      discovery: incompatibleDiscovery(reg),
      shutdown: () => Promise.reject(methodNotFound()),
      registry: {
        read: () => Promise.resolve(undefined),
        isCurrent: () => Promise.resolve(true),
      },
      kills,
    }),
  );
  assertEquals(outcome, { status: "stopped", exited: true, signalled: true });
  assertEquals(kills, [[reg.pid, "SIGTERM"]]);
});

test("stopCoreCommand fails closed when registration identity cannot be proven", async () => {
  const kills: Array<[number, string]> = [];
  const reg = registration(4096, { pid: nodeRuntime.pid });
  await assertRejects(
    () =>
      stopCoreCommand(
        stopOptions(),
        stopDeps({
          discovery: incompatibleDiscovery(reg),
          shutdown: () => Promise.reject(methodNotFound()),
          registry: {
            read: () => Promise.resolve(reg),
            isCurrent: () => Promise.resolve(false),
          },
          kills,
        }),
      ),
    CoreClientRpcError,
  );
  assertEquals(kills, []);
});

test("stopCoreCommand stops a real Core through the graceful path", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startCoreCommand(options({ stateDir }));
    try {
      await waitForRegistration(paths, () => true);
      const outcome = await stopCoreCommand(
        {
          ...options({ stateDir }),
          stopTimeoutMs: 5_000,
        },
        { wouldStopAncestor: () => false },
      );
      assertEquals(outcome, {
        status: "stopped",
        exited: true,
        signalled: false,
      });
      assertEquals(await handle.done, 0);
    } finally {
      await handle.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// `opensac core status` / `start` / `restart` / `pair`
// ---------------------------------------------------------------------------

interface LifecycleProbe {
  discoverCalls: number;
  ensureStartedCalls: number;
  selectedPasswords: Array<string | undefined>;
  closeCalls: number;
}

function lifecycleProbe(): LifecycleProbe {
  return {
    discoverCalls: 0,
    ensureStartedCalls: 0,
    selectedPasswords: [],
    closeCalls: 0,
  };
}

/** Builds an injected lifecycle client draining `discoveries` in order. */
function lifecycleClient(
  probe: LifecycleProbe,
  discoveries: CoreDiscoveryResult[],
  started?: CoreDiscoveryResult,
): CoreLifecycleClient {
  const queue = [...discoveries];
  let last: CoreDiscoveryResult = { status: "missing" };
  return {
    discover: () => {
      probe.discoverCalls++;
      const next = queue.shift();
      if (next !== undefined) last = next;
      return Promise.resolve(last);
    },
    ensureStarted: () => {
      probe.ensureStartedCalls++;
      return Promise.resolve(started ?? last);
    },
    setPassword: (password) => void probe.selectedPasswords.push(password),
    close: () => {
      probe.closeCalls++;
      return Promise.resolve();
    },
  };
}

function lifecycleOptions(
  overrides: Partial<CorePairOptions> = {},
): CorePairOptions {
  return {
    config: config(),
    stateDir: "core-lifecycle-test",
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    ...overrides,
  };
}

function lifecycleDeps(
  probe: LifecycleProbe,
  init: {
    discoveries: CoreDiscoveryResult[];
    started?: CoreDiscoveryResult;
    now?: () => number;
  },
): CoreLifecycleDependencies {
  return {
    createClient: () => lifecycleClient(probe, init.discoveries, init.started),
    ...(init.now === undefined ? {} : { now: init.now }),
  };
}

test("statusCoreCommand reports a running Core with its uptime", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await statusCoreCommand(
    lifecycleOptions({ config: config({ auth: true, passwords: ["pw"] }) }),
    lifecycleDeps(probe, {
      discoveries: [readyDiscovery(reg)],
      now: () => reg.startedAt + 65_000,
    }),
  );
  assertEquals(outcome, {
    status: "ready",
    running: true,
    auth: true,
    url: "http://127.0.0.1:1",
    pid: reg.pid,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    startedAt: reg.startedAt,
    uptimeMs: 65_000,
  });
  assertEquals(probe.ensureStartedCalls, 0);
  assertEquals(probe.closeCalls, 1);
});

test("statusCoreCommand reports a missing Core without starting one", async () => {
  const probe = lifecycleProbe();
  const outcome = await statusCoreCommand(
    lifecycleOptions(),
    lifecycleDeps(probe, { discoveries: [{ status: "missing" }] }),
  );
  assertEquals(outcome, {
    status: "missing",
    running: false,
    auth: false,
    reason: "no registered Core",
  });
  assertEquals(probe.ensureStartedCalls, 0);
  assertEquals(probe.closeCalls, 1);
});

test("statusCoreCommand projects a stale registration as not running", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096, { pid: await deadPid() });
  const outcome = await statusCoreCommand(
    lifecycleOptions(),
    lifecycleDeps(probe, {
      discoveries: [
        {
          status: "stale",
          registration: reg,
          reason: "registered Core process is not running",
        },
      ],
    }),
  );
  assertEquals(outcome, {
    status: "stale",
    running: false,
    auth: false,
    pid: reg.pid,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    startedAt: reg.startedAt,
    reason: "registered Core process is not running",
  });
});

test("launchCoreCommand reuses a healthy Core instead of launching a second one", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await launchCoreCommand(
    lifecycleOptions(),
    lifecycleDeps(probe, { discoveries: [readyDiscovery(reg)] }),
  );
  assertEquals(outcome, {
    status: "running",
    url: "http://127.0.0.1:1",
    pid: reg.pid,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
  });
  assertEquals(probe.ensureStartedCalls, 0);
  assertEquals(probe.closeCalls, 1);
});

test("launchCoreCommand starts a missing Core exactly once", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await launchCoreCommand(
    lifecycleOptions(),
    lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started: readyDiscovery(reg),
    }),
  );
  assertEquals(outcome.status, "started");
  assertEquals(outcome.pid, reg.pid);
  assertEquals(probe.ensureStartedCalls, 1);
});

test("launchCoreCommand refuses to replace an incompatible registered Core", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  await assertRejects(
    () =>
      launchCoreCommand(
        lifecycleOptions(),
        lifecycleDeps(probe, { discoveries: [incompatibleDiscovery(reg)] }),
      ),
    Error,
    "incompatible",
  );
  assertEquals(probe.ensureStartedCalls, 0);
});

const orphanLock: CoreLockInspection = {
  state: "orphan",
  reason: "missing-metadata",
  ageMs: 60_000,
  reclaimableByConsent: true,
  reclaimableAutomatically: false,
};

test("launchCoreCommand repairs a consented orphan lock before launching", async () => {
  const probe = lifecycleProbe();
  const started = readyDiscovery(registration(4096));
  let confirmCalls = 0;
  let reclaimCalls = 0;
  const outcome = await launchCoreCommand(lifecycleOptions(), {
    ...lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started,
    }),
    inspectLock: () => orphanLock,
    confirmLockRepair: () => {
      confirmCalls++;
      return true;
    },
    reclaimOrphanLock: () => {
      reclaimCalls++;
      return true;
    },
  });
  assertEquals(confirmCalls, 1);
  assertEquals(reclaimCalls, 1);
  assertEquals(probe.ensureStartedCalls, 1);
  assertEquals(outcome.status, "started");
});

test("launchCoreCommand declines the orphan repair without deleting or launching", async () => {
  const probe = lifecycleProbe();
  const started = readyDiscovery(registration(4096));
  let reclaimCalls = 0;
  await assertRejects(
    () =>
      launchCoreCommand(lifecycleOptions(), {
        ...lifecycleDeps(probe, {
          discoveries: [{ status: "missing" }],
          started,
        }),
        inspectLock: () => orphanLock,
        confirmLockRepair: () => false,
        reclaimOrphanLock: () => {
          reclaimCalls++;
          return true;
        },
      }),
    Error,
    "stale Core lock",
  );
  assertEquals(reclaimCalls, 0);
  assertEquals(probe.ensureStartedCalls, 0);
});

test("launchCoreCommand does not prompt or delete a lock when not interactive", async () => {
  const probe = lifecycleProbe();
  const started = readyDiscovery(registration(4096));
  let reclaimCalls = 0;
  const outcome = await launchCoreCommand(lifecycleOptions(), {
    ...lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started,
    }),
    inspectLock: () => orphanLock,
    isInteractive: () => false,
    reclaimOrphanLock: () => {
      reclaimCalls++;
      return true;
    },
  });
  // Headless: no consent prompt, no deletion; the launch proceeds so
  // CoreLock.acquire's own grace-gated self-heal (or busy error) decides.
  assertEquals(reclaimCalls, 0);
  assertEquals(probe.ensureStartedCalls, 1);
  assertEquals(outcome.status, "started");
});

test("launchCoreCommand leaves a held lock untouched", async () => {
  const probe = lifecycleProbe();
  const started = readyDiscovery(registration(4096));
  let confirmCalls = 0;
  await launchCoreCommand(lifecycleOptions(), {
    ...lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started,
    }),
    inspectLock: () => ({
      state: "held",
      owner: {
        token: "live-token",
        pid: nodeRuntime.pid,
        hostname: nodeRuntime.hostname(),
        timestamp: 1,
      },
      reclaimableByConsent: false,
      reclaimableAutomatically: false,
    }),
    confirmLockRepair: () => {
      confirmCalls++;
      return true;
    },
  });
  assertEquals(confirmCalls, 0);
  assertEquals(probe.ensureStartedCalls, 1);
});

test("restartCoreCommand stops the running Core before starting a replacement", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const stopped: string[] = [];
  const outcome = await restartCoreCommand(lifecycleOptions(), {
    ...lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started: readyDiscovery(reg),
    }),
    stop: (stoppedOptions) => {
      stopped.push(stoppedOptions.version ?? "");
      return Promise.resolve({
        status: "stopped" as const,
        exited: true,
        signalled: false,
      });
    },
  });
  assertEquals(stopped, [TEST_VERSION]);
  assertEquals(outcome.stopped, {
    status: "stopped",
    exited: true,
    signalled: false,
  });
  assertEquals(outcome.started.status, "started");
  assertEquals(probe.ensureStartedCalls, 1);
});

test("restartCoreCommand starts a Core when none was running", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await restartCoreCommand(lifecycleOptions(), {
    ...lifecycleDeps(probe, {
      discoveries: [{ status: "missing" }],
      started: readyDiscovery(reg),
    }),
    stop: () =>
      Promise.resolve({
        status: "absent" as const,
        exited: true,
        signalled: false,
      }),
  });
  assertEquals(outcome.stopped.status, "absent");
  assertEquals(outcome.started.status, "started");
});

test("restartCoreCommand refuses to start while the old Core is still exiting", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  await assertRejects(
    () =>
      restartCoreCommand(lifecycleOptions(), {
        ...lifecycleDeps(probe, {
          discoveries: [{ status: "missing" }],
          started: readyDiscovery(reg),
        }),
        stop: () =>
          Promise.resolve({
            status: "stopped" as const,
            exited: false,
            signalled: false,
          }),
      }),
    Error,
    "did not exit",
  );
  assertEquals(probe.ensureStartedCalls, 0);
});

test("pairCoreCommand reports the paired endpoint without a password", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await pairCoreCommand(
    lifecycleOptions(),
    lifecycleDeps(probe, { discoveries: [readyDiscovery(reg)] }),
  );
  assertEquals(outcome, {
    url: "http://127.0.0.1:1",
    pid: reg.pid,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    auth: false,
    verified: false,
  });
  assertEquals(probe.selectedPasswords, []);
  assertEquals(probe.closeCalls, 1);
});

test("pairCoreCommand verifies a candidate password against the Core", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  const outcome = await pairCoreCommand(
    lifecycleOptions({
      config: config({ auth: true, passwords: ["secret"] }),
      password: "secret",
    }),
    lifecycleDeps(probe, {
      discoveries: [readyDiscovery(reg), readyDiscovery(reg)],
    }),
  );
  assertEquals(outcome.verified, true);
  assertEquals(probe.selectedPasswords, ["secret"]);
});

test("pairCoreCommand rejects a candidate password the Core refuses", async () => {
  const probe = lifecycleProbe();
  const reg = registration(4096);
  await assertRejects(
    () =>
      pairCoreCommand(
        lifecycleOptions({
          config: config({ auth: true, passwords: ["secret"] }),
          password: "wrong",
        }),
        lifecycleDeps(probe, {
          discoveries: [
            readyDiscovery(reg),
            {
              status: "unauthenticated",
              registration: reg,
              error: new CoreAuthenticationError(),
            },
          ],
        }),
      ),
    Error,
    "rejected",
  );
  assertEquals(probe.selectedPasswords, ["wrong"]);
});

test("pairCoreCommand refuses a password when core auth is disabled", async () => {
  const probe = lifecycleProbe();
  await assertRejects(
    () =>
      pairCoreCommand(
        lifecycleOptions({ password: "secret" }),
        lifecycleDeps(probe, { discoveries: [] }),
      ),
    Error,
    "core.auth is disabled",
  );
  assertEquals(probe.closeCalls, 0);
});

test("pairCoreCommand explains how to start a Core that is not running", async () => {
  const probe = lifecycleProbe();
  await assertRejects(
    () =>
      pairCoreCommand(
        lifecycleOptions(),
        lifecycleDeps(probe, { discoveries: [{ status: "missing" }] }),
      ),
    Error,
    "opensac core start",
  );
  assertEquals(probe.closeCalls, 1);
});

test("status, start, and pair project a real running Core", async () => {
  await withStateDir(async (stateDir) => {
    const handle = await startCoreCommand(options({ stateDir }));
    try {
      const deps = { stateDir };
      const status = await statusCoreCommand(options({ stateDir }), deps);
      assertEquals(status.running, true);
      assertEquals(status.url, handle.url);
      assertEquals(status.uptimeMs !== undefined && status.uptimeMs >= 0, true);

      const start = await launchCoreCommand(options({ stateDir }), deps);
      assertEquals(start.status, "running");
      assertEquals(start.url, handle.url);

      const pair = await pairCoreCommand(options({ stateDir }), deps);
      assertEquals(pair.url, handle.url);
      assertEquals(pair.auth, false);
      assertEquals(pair.verified, false);
    } finally {
      await handle.stop();
    }
  });
});
