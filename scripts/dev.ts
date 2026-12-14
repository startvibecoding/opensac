// Runs the source CLI/TUI against an isolated development Core profile.
//
// Self-iteration edits this repository while an agent may itself be running
// inside a production Core. Pointing source commands at the user's real config
// directory either attaches to that stale production Core or (on a protocol
// change) competes with and replaces it. This launcher gives every checkout
// its own state directory and an OS-assigned ephemeral Core port, and strips
// internal launcher/build identity variables inherited from a parent Core.

import { createHash } from "node:crypto";
import { runtime } from "../src/platform/runtime.ts";
import { configDir } from "../src/platform/platform.ts";
import { dirname, fromFileUrl, join, resolve } from "../src/compat/path.ts";
import {
  CORE_INTERNAL_ENV_KEYS,
  CORE_PID_ENV,
} from "../src/core/process_guard.ts";

const DEV_STATE_SUBDIR = "opensac-dev";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Stable short directory key for one repository checkout. */
export function devCheckoutKey(repoDir: string): string {
  return createHash("sha256")
    .update(resolve(repoDir))
    .digest("hex")
    .slice(0, 12);
}

/**
 * Resolves the isolated state directory for source development.
 *
 * `OPENSAC_DEV_DIR` is an explicit override; otherwise the directory sits under
 * the user's state/cache area keyed by the checkout path, keeping API keys and
 * sessions out of the worktree.
 */
export function resolveDevStateDir(
  repoDir: string,
  env: Pick<typeof runtime.env, "get"> = runtime.env,
): string {
  const explicit = env.get("OPENSAC_DEV_DIR")?.trim() ?? "";
  if (explicit !== "") return resolve(explicit);
  const home = env.get("HOME") ?? env.get("USERPROFILE") ?? "";
  const xdgState = env.get("XDG_STATE_HOME")?.trim() ?? "";
  const root =
    xdgState !== ""
      ? join(xdgState, DEV_STATE_SUBDIR)
      : home !== ""
        ? join(home, ".local", "state", DEV_STATE_SUBDIR)
        : join(repoDir, ".opensac-dev");
  return join(root, devCheckoutKey(repoDir));
}

/**
 * Creates or refreshes the dev profile's settings.json.
 *
 * On first use the user's provider configuration is copied (never session
 * state) so the dev TUI can use their configured models; Core binding is always
 * pinned to loopback with `port: 0` so it can never touch the shared Core's
 * fixed port or another checkout's dev Core.
 */
export async function prepareDevStateDir(
  stateDir: string,
  userConfigDir: string,
): Promise<void> {
  await runtime.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const settingsPath = join(stateDir, "settings.json");
  let current: Record<string, unknown> = {};
  let existed = false;
  try {
    const text = await runtime.readTextFile(settingsPath);
    const parsed = JSON.parse(text);
    existed = true;
    if (isRecord(parsed)) current = parsed;
  } catch {
    // Missing or unreadable: seed below.
  }
  if (!existed) {
    try {
      const seedText = await runtime.readTextFile(
        join(userConfigDir, "settings.json"),
      );
      const parsed = JSON.parse(seedText);
      if (isRecord(parsed)) current = parsed;
    } catch {
      // No user settings to seed from; the dev profile still works with
      // environment/provider defaults.
    }
  }
  // Session storage belongs to this profile, not the user's real directory.
  delete current.sessionDir;
  const existingCore = isRecord(current.core) ? current.core : {};
  current.core = {
    ...existingCore,
    host: "127.0.0.1",
    port: 0,
    auth: false,
    passwords: [],
  };
  await runtime.writeTextFile(
    settingsPath,
    `${JSON.stringify(current, null, 2)}\n`,
    { mode: 0o600 },
  );
  // Provider env values (for example `${DEEPSEEK_API_KEY}`) live in env.json.
  // Seed it once so the isolated profile resolves the same credentials without
  // pointing its state at the user's real directory.
  const envPath = join(stateDir, "env.json");
  let envExists = false;
  try {
    await runtime.stat(envPath);
    envExists = true;
  } catch {
    // Missing: seed from the user's config when available.
  }
  if (!envExists) {
    try {
      const userEnv = await runtime.readTextFile(
        join(userConfigDir, "env.json"),
      );
      await runtime.writeTextFile(envPath, userEnv, { mode: 0o600 });
    } catch {
      // No user env.json; the dev profile still works with process env.
    }
  }
}

/** Builds the child environment for the source CLI under the dev profile. */
export function devChildEnvironment(
  stateDir: string,
  baseEnv: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = { ...baseEnv };
  for (const key of CORE_INTERNAL_ENV_KEYS) delete next[key];
  delete next[CORE_PID_ENV];
  delete next.MOTHX_DIR;
  next.OPENSAC_DIR = stateDir;
  return next;
}

async function main(): Promise<void> {
  const repoDir = resolve(dirname(fromFileUrl(import.meta.url)), "..");
  const userConfigDir = configDir();
  const stateDir = resolveDevStateDir(repoDir, runtime.env);
  await prepareDevStateDir(stateDir, userConfigDir);
  const env = devChildEnvironment(stateDir, runtime.env.toObject());
  const preload = join(repoDir, "scripts", "test", "preload.mjs");
  const entry = join(repoDir, "src", "main.ts");
  const result = await new runtime.Command(runtime.execPath(), {
    args: ["--import", preload, entry, ...runtime.args],
    env,
    clearEnv: true,
    cwd: runtime.cwd(),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!result.success) {
    runtime.exit(result.code > 0 ? result.code : 1);
  }
}

if (import.meta.main) {
  await main();
}
