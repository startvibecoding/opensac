//
// The Go original tracks temporary Seatbelt profiles in a map keyed by
// *exec.Cmd and removes them from CleanupCommand. Node has no such handle, so
// the removal is attached to the returned CommandSpec's `cleanup` hook instead.

import { runtime } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { lookPathSync, shellArgs, tempDir } from "../platform/platform.ts";
import { protectedGitPaths } from "./git_paths.ts";
import {
  type CommandSpec,
  type ExecOpts,
  type GitAccessSandbox,
  type Options,
} from "./sandbox.ts";
import { Level } from "./sandbox.ts";
import { createFilePolicy, type FilePolicy } from "./policy.ts";
import { gitScopeFromContext } from "./git.ts";
import {
  gitWriteScope as verifiedGitWriteScope,
  verifiedGitWritePaths,
} from "./git_paths.ts";

/** Implements sandboxing using macOS sandbox-exec (Seatbelt). */
export class MacSandbox implements GitAccessSandbox {
  #level: Level;
  #projectDir: string;
  #options: Options;
  #available: boolean | undefined;
  #filePolicy: FilePolicy;

  constructor(projectDir: string, level: Level, opts: Options = {}) {
    this.#level = level;
    this.#projectDir = path.resolve(projectDir);
    this.#options = opts;
    this.#filePolicy = createFilePolicy(this.#projectDir, level, opts);
  }

  checkFileAccess(target: string, write: boolean): Error | undefined {
    return this.#filePolicy.checkFileAccess(target, write);
  }

  gitWriteProtected(): boolean {
    return this.#options.protectGit === true;
  }

  gitWriteScope(): string {
    if (this.#level === Level.Strict) {
      throw new Error(
        "legacy strict sandbox is read-only; migrate to standard to enable project writes",
      );
    }
    return verifiedGitWriteScope(this.#projectDir, this.#options.deniedPaths);
  }

  /** Checks if sandbox-exec is available on this system. */
  isAvailable(): boolean {
    if (this.#available !== undefined) return this.#available;

    const execPath = lookPathSync("sandbox-exec");
    if (execPath === null) {
      this.#available = false;
      return false;
    }
    // Verify that the host accepts a real profile, rather than only checking
    // that the legacy executable exists.
    try {
      const result = new runtime.Command(execPath, {
        args: ["-p", "(version 1) (allow default)", "/usr/bin/true"],
        stdout: "null",
        stderr: "null",
      }).outputSync();
      this.#available = result.success;
    } catch {
      this.#available = false;
    }
    return this.#available;
  }

  name(): string {
    return "sandbox-exec";
  }

  level(): Level {
    return this.#level;
  }

  /** Wraps a command for execution inside the macOS sandbox. */
  wrapCommand(
    _signal: AbortSignal | undefined,
    shell: string,
    cmd: string,
    opts: ExecOpts,
  ): CommandSpec {
    return this.#wrap(shell, cmd, opts);
  }

  wrapCommandWithGitAccess(
    signal: AbortSignal | undefined,
    shell: string,
    cmd: string,
    opts: ExecOpts,
  ): CommandSpec {
    const scope = gitScopeFromContext(signal);
    if (scope === "" || scope !== this.gitWriteScope()) {
      throw new Error("Git write scope changed after approval");
    }
    const gitPaths = verifiedGitWritePaths(
      this.#projectDir,
      this.#options.deniedPaths,
    );
    return this.#wrap(shell, cmd, opts, gitPaths);
  }

  #wrap(
    shell: string,
    cmd: string,
    opts: ExecOpts,
    gitPaths?: string[],
  ): CommandSpec {
    const profile = this.buildProfile(opts, gitPaths !== undefined, gitPaths);

    // Create a temporary profile file with a unique name to avoid races.
    let profilePath: string;
    try {
      profilePath = runtime.makeTempFileSync({
        dir: tempDir(),
        prefix: "vibecoding-sandbox-",
        suffix: ".sb",
      });
      runtime.writeTextFileSync(profilePath, profile);
      runtime.chmodSync(profilePath, 0o600);
    } catch {
      // Fallback: a command that will fail, matching the Go implementation.
      return { program: "false", args: [] };
    }

    const spec: CommandSpec = {
      program: "sandbox-exec",
      args: ["-f", profilePath, shell, ...shellArgs(shell, cmd)],
      env: [...envEntries(opts.dropEnv), ...mapEnv(opts.envVars)],
      cleanup: () => {
        try {
          runtime.removeSync(profilePath);
        } catch {
          // Removing an already-removed profile is a no-op.
        }
      },
    };
    if (opts.workDir) spec.cwd = opts.workDir;
    return spec;
  }

  /** Generates a Seatbelt profile string based on the level and policy. */
  buildProfile(
    opts: ExecOpts,
    allowGitWrite = false,
    gitPaths: string[] = [],
  ): string {
    let b = "";

    // Default-deny policy; only explicitly allowed operations are permitted.
    b += "(version 1)\n(deny default)\n";

    // Allow process execution for common shells and tools.
    b += "(allow process-exec\n";
    for (const bin of [
      "/bin",
      "/usr/bin",
      "/usr/local/bin",
      "/opt/homebrew/bin",
    ]) {
      b += `    (subpath "${bin}")\n`;
    }
    b += ")\n";

    const allowedPaths: string[] = [];
    if (this.#projectDir !== "") allowedPaths.push(this.#projectDir);
    allowedPaths.push(tempDir());

    const home = runtime.env.get("HOME") ?? "";
    if (home !== "") {
      allowedPaths.push(
        path.join(home, ".config"),
        path.join(home, ".cache"),
        path.join(home, ".opensac"),
      );
    }
    allowedPaths.push(...(this.#options.allowedWrite ?? []));
    allowedPaths.push(...(this.#options.allowedRead ?? []));
    allowedPaths.push(...(opts.writablePaths ?? []));
    allowedPaths.push(...(opts.readOnlyPaths ?? []));
    allowedPaths.push(...gitPaths);

    for (let p of allowedPaths) {
      const strictProject =
        this.#level === Level.Strict && path.normalize(p) === this.#projectDir;
      p = seatbeltQuotePath(p);
      if (p === "") continue;
      if (strictProject) {
        b += `(allow file-read* (subpath "${p}"))\n`;
      } else {
        b += `(allow file-read* file-write* (subpath "${p}"))\n`;
      }
    }
    for (let p of this.#options.deniedPaths ?? []) {
      p = seatbeltQuotePath(p);
      if (p !== "") {
        b += `(deny file-read* file-write* (subpath "${p}"))\n`;
      }
    }
    if (this.#options.protectGit === true && !allowGitWrite) {
      for (const p of protectedGitPaths(this.#projectDir)) {
        const quoted = seatbeltQuotePath(p);
        if (quoted !== "") {
          b += `(deny file-write* (subpath "${quoted}"))\n`;
        }
      }
    }

    if (!this.#options.allowNetwork) {
      b += "(deny network*)\n";
    }

    return b;
  }
}

/** Creates a macOS sandbox (empty policy unless `opts` is given). */
export function createMacSandbox(
  projectDir: string,
  level: Level,
  opts: Options = {},
): MacSandbox {
  return new MacSandbox(projectDir, level, opts);
}

function seatbeltQuotePath(p: string): string {
  const clean = path.normalize(p);
  if (clean === "." || clean === "") return "";
  return clean.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function envEntries(dropEnv: string[] | undefined): string[] {
  const dropped = new Set(dropEnv ?? []);
  return Object.entries(runtime.env.toObject())
    .filter(([k]) => !dropped.has(k))
    .map(([k, v]) => `${k}=${v}`);
}

function mapEnv(envVars: Record<string, string> | undefined): string[] {
  return Object.entries(envVars ?? {}).map(([k, v]) => `${k}=${v}`);
}
