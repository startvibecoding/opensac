// Per-run sandbox resolution. Mode presets decide the default level bound:
// Agent requires the workspace-writable Standard sandbox (explicit isolation
// and inherited bounds can only tighten it), while Yolo and OS default to no
// sandbox unless the user explicitly enabled one. A required backend that
// cannot be realized fails closed instead of silently running unsandboxed.

import { sandboxLevelFromSettings, type Settings } from "../config/settings.ts";
import {
  createManager,
  type Manager as SandboxManager,
  type Options as SandboxOptions,
  type Sandbox,
  createNoneSandbox,
  Level,
  levelString,
} from "../sandbox/mod.ts";
import { MODE_AGENT } from "./source.ts";

/** The resolved per-run sandbox backend and any requirement error. */
export interface RunSandboxResolution {
  sandbox: Sandbox;
  error?: Error;
}

function sandboxOptions(settings: Settings | undefined): SandboxOptions {
  const s = settings?.sandbox;
  if (s === undefined) return {};
  return {
    bwrapPath: s.bwrapPath,
    allowNetwork: s.allowNetwork,
    allowedRead: s.allowedRead,
    allowedWrite: s.allowedWrite,
    deniedPaths: s.deniedPaths,
    passEnv: s.passEnv,
    tmpSize: s.tmpSize,
    protectGit: s.protectGit,
  };
}

/**
 * Resolves the effective sandbox for one run. `current` is the session's
 * current backend, `manager` the shared manager, and `enabled` the explicit
 * session/entry capability that requires isolation in any mode.
 */
export function resolveRunSandbox(
  mode: string,
  directory: string,
  settings: Settings | undefined,
  manager: SandboxManager | undefined,
  current: Sandbox | undefined,
  enabled: boolean,
  inherited?: Level,
): RunSandboxResolution {
  let level = sandboxLevelFromSettings(settings);
  if (current !== undefined && current.level() < level) {
    level = current.level();
  }
  if (inherited !== undefined && inherited < level) {
    level = inherited;
  }
  if (manager !== undefined && manager.getActive().level() < level) {
    level = manager.getActive().level();
  }
  if (
    level === Level.None &&
    (enabled ||
      mode === MODE_AGENT ||
      (manager !== undefined && manager.fallbackError() !== undefined))
  ) {
    level = Level.Standard;
  }
  if (level === Level.None) {
    return { sandbox: createNoneSandbox() };
  }
  if (
    current !== undefined &&
    current.level() === level &&
    current.isAvailable()
  ) {
    return { sandbox: current };
  }
  let activeManager = manager;
  if (activeManager === undefined) {
    activeManager = createManager(directory, sandboxOptions(settings));
  }
  try {
    return { sandbox: activeManager.getForLevel(level) };
  } catch (err) {
    const cause = err instanceof Error ? err : new Error(String(err));
    return {
      sandbox: activeManager.filePolicy(level),
      error: new Error(
        `bash requires ${levelString(level)} sandbox: ${cause.message}`,
      ),
    };
  }
}
