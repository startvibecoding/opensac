// Preload hook for the Node test runner (`node --test`) and the CLI entry.
//
// Three things must happen before any application module loads:
//   1. Node runtime modules are loaded by `src/platform/runtime.ts`, which
//      also installs the Web `Worker` and fetch globals.
//   2. JSX-bearing `.tsx` sources (the Ink TUI) are transpiled, since Node has
//      no built-in JSX support.
//   3. Test processes are isolated from the developer's real OpenSAC config
//      directory by default: each test run gets a temporary OPENSAC_DIR with
//      an OS-assigned Core port, so a forgotten override can never read, write,
//      or stop the Core the developer is actually using.
//
// Registering this file with `--import` guarantees all three in every child
// process the test runner spawns.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const INTERNAL_ENV_KEYS = [
  "OPENSAC_BUILD_VERSION",
  "OPENSAC_VCS_REVISION",
  "OPENSAC_VCS_MODIFIED",
  "OPENSAC_CORE_VERSION",
  "OPENSAC_CORE_PROTOCOL_VERSION",
  "OPENSAC_CORE_PID",
];

function defaultConfigDir() {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || "";
    return appData
      ? resolve(join(appData, "opensac"))
      : resolve(join(home, "AppData", "Roaming", "opensac"));
  }
  return resolve(join(home, ".opensac"));
}

function isolateTestProcess() {
  // `NODE_TEST_CONTEXT` is set by Node's test runner in each test child.
  if (!process.env.NODE_TEST_CONTEXT) return;
  // A nested child spawned by a test (for example the CLI subprocess helper)
  // inherits the parent's isolated root and any explicit OPENSAC_DIR override;
  // do not replace that with a new directory.
  if (process.env.OPENSAC_TEST_ROOT) return;

  const originalDir = process.env.OPENSAC_DIR ?? process.env.MOTHX_DIR;
  process.env.OPENSAC_TEST_REAL_CONFIG_DIR = resolve(
    originalDir && originalDir.trim() !== "" ? originalDir : defaultConfigDir(),
  );
  const root = mkdtempSync(join(tmpdir(), "opensac-test-root-"));
  process.env.OPENSAC_TEST_ROOT = root;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, "settings.json"),
    `${JSON.stringify(
      {
        core: {
          host: "127.0.0.1",
          port: 0,
          auth: false,
          passwords: [],
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  process.env.OPENSAC_DIR = stateDir;
  delete process.env.MOTHX_DIR;
  for (const key of INTERNAL_ENV_KEYS) delete process.env[key];
  process.on("exit", () => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a test-only directory.
    }
  });
}

isolateTestProcess();

register(
  new URL("../loader/ts_loader.mjs", import.meta.url),
  fileURLToPath(new URL("../../", import.meta.url)),
);

await import(new URL("../../src/platform/runtime.ts", import.meta.url));
