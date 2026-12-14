import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assert, assertEquals } from "../compat/assert.ts";
import { type ResolvedCoreConfig } from "./config.ts";
import { CoreClient, type CoreLauncher } from "./client.ts";
import { CoreLockBusyError } from "./lock.ts";
import { CorePaths } from "./paths.ts";
import { CoreRegistry } from "./registry.ts";
import { CORE_METHODS, type CoreInfo } from "./protocol.ts";
import {
  CORE_PROTOCOL_VERSION,
  CoreServer,
  type CoreServerOptions,
} from "./server.ts";
import { type CoreCommandHandle, startCoreCommand } from "../cli/core.ts";
import { CORE_RUNTIME_METHODS } from "./runtime_protocol.ts";
import { test } from "#testing";

const TEST_VERSION = "0.1.0-core-integration-test";
const TEST_PROTOCOL_VERSION = 23;
const PASSWORDS = ["integration-password-one", "integration-password-two"];
const EXPECTED_INFO: CoreInfo = {
  version: TEST_VERSION,
  protocolVersion: TEST_PROTOCOL_VERSION,
  coreProtocolVersion: CORE_PROTOCOL_VERSION,
  features: [
    CORE_METHODS.health,
    CORE_METHODS.info,
    CORE_METHODS.shutdown,
    CORE_METHODS.clientsList,
    CORE_METHODS.ticket,
    ...Object.values(CORE_RUNTIME_METHODS),
  ],
};

// This smoke test covers the infrastructure foundation only. It does not claim
// that TUI, CLI, or ACP have migrated to the Core runtime host.

function coreConfig(): ResolvedCoreConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    auth: true,
    passwords: [...PASSWORDS],
  };
}

function commandOptions(stateDir: string) {
  return {
    stateDir,
    config: coreConfig(),
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
  };
}

function clientOptions(
  stateDir: string,
  overrides: Partial<{
    launcher: CoreLauncher;
    password: string;
    startTimeoutMs: number;
    config: ResolvedCoreConfig;
  }> = {},
) {
  return {
    stateDir,
    version: TEST_VERSION,
    protocolVersion: TEST_PROTOCOL_VERSION,
    config: coreConfig(),
    startTimeoutMs: 3_000,
    ...overrides,
  };
}

async function withStateDir(
  test: (stateDir: string, paths: CorePaths) => Promise<void>,
): Promise<void> {
  const stateDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-integration-",
  });
  try {
    await test(stateDir, CorePaths.fromStateDir(stateDir));
  } finally {
    await nodeRuntime.remove(stateDir, { recursive: true });
  }
}

async function waitForRegistration(
  paths: CorePaths,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const registration = await new CoreRegistry(paths).read();
    if (registration !== undefined && registration.port > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for Core registration");
}

async function assertLiveCore(client: CoreClient): Promise<void> {
  assertEquals((await client.health()).healthy, true);
  assertEquals(await client.call<CoreInfo>(CORE_METHODS.info), EXPECTED_INFO);
}

test("Core foundation exposes the locked, registered, authenticated client path", async () => {
  await withStateDir(async (firstStateDir, firstPaths) => {
    const handle = await startCoreCommand(commandOptions(firstStateDir));
    let client: CoreClient | undefined;

    try {
      client = new CoreClient(
        clientOptions(firstStateDir, { password: PASSWORDS[1] }),
      );
      const registration = await new CoreRegistry(firstPaths).read();
      assert(registration !== undefined);
      assertEquals(registration?.version, TEST_VERSION);
      assertEquals(registration?.protocolVersion, TEST_PROTOCOL_VERSION);
      assertEquals(registration?.port > 0, true);
      assertEquals(
        (await nodeRuntime.lstat(firstPaths.lockFile)).isDirectory,
        true,
      );

      const discovered = await client.discover();
      assertEquals(discovered.status, "ready");
      await assertLiveCore(client);
    } finally {
      try {
        await client?.close();
      } finally {
        await handle.stop();
      }
    }

    assertEquals(await new CoreRegistry(firstPaths).read(), undefined);

    await withStateDir(async (secondStateDir, secondPaths) => {
      let secondHandle: CoreCommandHandle | undefined;
      let secondClient: CoreClient | undefined;
      let launchPromise: Promise<void> | undefined;
      const launcher: CoreLauncher = () => {
        launchPromise = (async () => {
          secondHandle = await startCoreCommand(commandOptions(secondStateDir));
        })();
        return launchPromise;
      };

      try {
        secondClient = new CoreClient(
          clientOptions(secondStateDir, {
            launcher,
            password: PASSWORDS[0],
          }),
        );
        const started = await secondClient.ensureStarted();
        assertEquals(started.status, "ready");
        await assertLiveCore(secondClient);
        assert((await new CoreRegistry(secondPaths).read()) !== undefined);
      } finally {
        try {
          await secondClient?.close();
        } finally {
          // ensureStarted may observe the registration just before the
          // launcher resolves with its handle. Wait for that assignment so
          // cleanup never skips stopping the Core it just discovered.
          await launchPromise?.catch(() => undefined);
          await secondHandle?.stop();
        }
      }

      assertEquals(await new CoreRegistry(secondPaths).read(), undefined);
    });
  });
});

test("concurrent Core clients share one locked registration and server", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handles: CoreCommandHandle[] = [];
    let serverStarts = 0;

    const launch: CoreLauncher = async () => {
      try {
        const handle = await startCoreCommand(commandOptions(stateDir), {
          createServer: (serverOptions: CoreServerOptions) => {
            serverStarts++;
            return new CoreServer(serverOptions);
          },
        });
        handles.push(handle);
      } catch (error) {
        if (!(error instanceof CoreLockBusyError)) throw error;
        await waitForRegistration(paths);
      }
    };

    let firstClient: CoreClient | undefined;
    let secondClient: CoreClient | undefined;

    try {
      firstClient = new CoreClient(
        clientOptions(stateDir, {
          launcher: launch,
          password: PASSWORDS[0],
        }),
      );
      secondClient = new CoreClient(
        clientOptions(stateDir, {
          launcher: launch,
          password: PASSWORDS[1],
        }),
      );
      const [first, second] = await Promise.all([
        firstClient.ensureStarted(),
        secondClient.ensureStarted(),
      ]);
      assertEquals(first.status, "ready");
      assertEquals(second.status, "ready");
      assertEquals(serverStarts, 1);

      const registration = await new CoreRegistry(paths).read();
      assert(registration !== undefined);
      assertEquals(await new CoreRegistry(paths).isCurrent(registration), true);
      assertEquals(registration.port > 0, true);

      await assertLiveCore(firstClient);
      await assertLiveCore(secondClient);
    } finally {
      try {
        await firstClient?.close();
      } finally {
        try {
          await secondClient?.close();
        } finally {
          for (const handle of handles) await handle.stop();
        }
      }
    }

    assertEquals(await new CoreRegistry(paths).read(), undefined);
  });
});

test("the client that started the shared Core can exit without disconnecting another client", async () => {
  // TUI #1 auto-starts the shared Core; TUI #2 attaches as a plain client.
  // Closing TUI #1 must not stop the Core or drop TUI #2's connections: the
  // shared Core outlives every client, and only `core.shutdown`, a signal to
  // the Core process itself, or an ownership-forced replacement stops it.
  await withStateDir(async (stateDir, paths) => {
    const handles: CoreCommandHandle[] = [];
    let serverStarts = 0;
    // Event sockets dial with a bare `new WebSocket(url)`, which cannot carry
    // the bearer header, so this lifecycle scenario exercises the shared
    // discovery/locking path with auth disabled. The authenticated RPC paths
    // are covered by the other integration tests.
    const openConfig: ResolvedCoreConfig = {
      host: "127.0.0.1",
      port: 0,
      auth: false,
      passwords: [],
    };
    const launch: CoreLauncher = async () => {
      try {
        const handle = await startCoreCommand(
          {
            ...commandOptions(stateDir),
            config: openConfig,
          },
          {
            createServer: (serverOptions: CoreServerOptions) => {
              serverStarts++;
              return new CoreServer(serverOptions);
            },
          },
        );
        handles.push(handle);
      } catch (error) {
        if (!(error instanceof CoreLockBusyError)) throw error;
        await waitForRegistration(paths);
      }
    };
    const launcherClient = new CoreClient(
      clientOptions(stateDir, {
        launcher: launch,
        config: openConfig,
      }),
    );
    // The survivor must never need to launch a second Core.
    const survivorClient = new CoreClient(
      clientOptions(stateDir, {
        config: openConfig,
        launcher: () =>
          Promise.reject(
            new Error("a live shared Core must not be relaunched"),
          ),
      }),
    );
    let survivorEvents:
      Awaited<ReturnType<CoreClient["connectEvents"]>> | undefined;
    try {
      await launcherClient.ensureStarted();
      assertEquals(serverStarts, 1);

      // Both attach; the survivor holds an event socket as a TUI does.
      await assertLiveCore(survivorClient);
      survivorEvents = await survivorClient.connectEvents();
      assertEquals(survivorEvents.connected, true);

      // TUI #1 exits: its client drops all local state.
      await launcherClient.close();

      // The Core is untouched: still registered, still answering, and the
      // survivor's RPC path and event socket both remain live.
      const registration = await new CoreRegistry(paths).read();
      assert(registration !== undefined, "the registration must survive");
      assertEquals(await new CoreRegistry(paths).isCurrent(registration), true);
      await assertLiveCore(survivorClient);
      assertEquals(survivorEvents.connected, true);
      assertEquals(serverStarts, 1);
    } finally {
      try {
        await survivorEvents?.close();
      } finally {
        try {
          await survivorClient.close();
        } finally {
          for (const handle of handles) await handle.stop();
        }
      }
    }
  });
});

test("a core.shutdown request stops the Core command and releases ownership", async () => {
  await withStateDir(async (stateDir, paths) => {
    const handle = await startCoreCommand(commandOptions(stateDir));
    try {
      assert((await new CoreRegistry(paths).read()) !== undefined);

      const client = new CoreClient(clientOptions(stateDir));
      try {
        assertEquals(await client.shutdown(), { ok: true });
      } finally {
        await client.close();
      }

      // The request runs the same idempotent stop path as a termination
      // signal: server stop, runtime close, registration removal, lock
      // release, and a clean lifecycle exit code.
      assertEquals(await handle.done, 0);
      assertEquals(await new CoreRegistry(paths).read(), undefined);
    } finally {
      await handle.stop();
    }

    // The released lock lets a fresh Core own the same state directory.
    const second = await startCoreCommand(commandOptions(stateDir));
    try {
      assert((await new CoreRegistry(paths).read()) !== undefined);
    } finally {
      await second.stop();
    }
  });
});
