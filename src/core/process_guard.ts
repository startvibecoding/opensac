// Guards that keep development and test commands from stopping the Core that
// is hosting them, and that keep a Core's internal launch pins out of the
// commands its tools spawn.
//
// A running Core is a process lifetime boundary: stopping it cancels every
// active run it owns. During self-iteration an agent's bash tool is a
// descendant of that Core, so an ordinary `opensac core restart` or an
// incompatible TUI auto-replacement would otherwise terminate the very process
// running the task.

import { runtime } from "../platform/runtime.ts";
import { resolve } from "../compat/path.ts";

/** Environment marker naming the Core process hosting this process tree. */
export const CORE_PID_ENV = "OPENSAC_CORE_PID";

/**
 * Internal launch/build identity variables. They describe the Core process
 * that spawned a command, never the command's own source tree, so they must
 * not leak into dev commands, tests, or sandboxed tools.
 */
export const CORE_INTERNAL_ENV_KEYS = [
  "OPENSAC_BUILD_VERSION",
  "OPENSAC_VCS_REVISION",
  "OPENSAC_VCS_MODIFIED",
  "OPENSAC_CORE_VERSION",
  "OPENSAC_CORE_PROTOCOL_VERSION",
] as const;

/** Keys filtered out of a tool child's inherited environment. */
export const CORE_TOOL_DROP_ENV_KEYS = [
  ...CORE_INTERNAL_ENV_KEYS,
  CORE_PID_ENV,
] as const;

/**
 * Enters the process environment of a Core host: claim it for this PID and
 * discard inherited launcher pins that belonged to a parent Core/client.
 */
export function enterCoreHostEnvironment(): void {
  for (const key of CORE_INTERNAL_ENV_KEYS) runtime.env.delete(key);
  runtime.env.set(CORE_PID_ENV, String(runtime.pid));
}

/** Returns true when the target PID is the Core named by this environment. */
export function isHostingCorePid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const marker = runtime.env.get(CORE_PID_ENV)?.trim() ?? "";
  if (marker === "") return false;
  return Number(marker) === pid;
}

/**
 * Reports whether `targetPid` is a strict ancestor of this process, or the
 * Core that marked this environment. A same-PID call is deliberately false so
 * in-process lifecycle APIs (and tests) can still manage their own registration;
 * a child process asking to stop its parent Core is the destructive case.
 */
export async function isAncestorProcess(
  targetPid: number,
  parentPid?: (pid: number) => Promise<number | undefined> | number | undefined,
): Promise<boolean> {
  if (isHostingCorePid(targetPid)) return true;
  if (!Number.isInteger(targetPid) || targetPid <= 0) return false;
  if (targetPid === runtime.pid) return false;

  let pid = runtime.ppid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 128; depth += 1) {
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) return false;
    if (pid === targetPid) return true;
    seen.add(pid);
    pid =
      parentPid !== undefined
        ? ((await parentPid(pid)) ?? 0)
        : ((await defaultParentPid(pid)) ?? 0);
  }
  return false;
}

async function defaultParentPid(pid: number): Promise<number | undefined> {
  if (pid === runtime.pid) return runtime.ppid;
  if (runtime.build.os !== "linux") return undefined;
  try {
    const stat = await runtime.readTextFile(`/proc/${pid}/stat`);
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    // Fields after ") " are: state ppid pgrp session ...
    const fields = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid >= 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses a destructive lifecycle action against the developer's real config
 * directory when this process is running under the test preload isolation.
 */
export function assertIsolatedTestStateDir(stateDir: string): void {
  const real = runtime.env.get("OPENSAC_TEST_REAL_CONFIG_DIR")?.trim() ?? "";
  if (real === "") return;
  if (resolve(stateDir) !== resolve(real)) return;
  throw new Error(
    `Refusing to use the developer's real OpenSAC config directory (${real}) during tests; use an isolated temporary OPENSAC_DIR`,
  );
}
