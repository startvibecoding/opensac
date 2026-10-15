// The npm distribution channel for plugins (proposal §8).
//
// `opensac plugin install <npm-spec>` resolves a package through the user's own
// npm, stages it in a private prefix, and hands the staged package to the same
// manifest reader a local install uses. Three properties are deliberate:
//
//   * **npm does the resolving.** The host never re-implements registry
//     protocol, version ranges, or tarball extraction; it runs the package
//     manager that is already on the machine.
//   * **install scripts never run** (`--ignore-scripts`). Installing a plugin
//     writes files and grants trust; it does not execute the package's
//     postinstall, which is the difference between "installed" and "ran".
//   * **staging is disposable.** The package is copied into the global plugin
//     directory only after its manifest has been read and validated, so a
//     failed or non-plugin package leaves nothing behind.

import { dirname, join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { isWindows } from "../../platform/platform.ts";

/** One staged plugin package, ready to be read and copied. */
export interface StagedPluginPackage {
  /** Absolute path of the staged package directory. */
  dir: string;
  /** The package name the spec resolved to. */
  packageName: string;
}

/** The npm program to run, and any leading arguments it needs. */
export interface NpmProgram {
  command: string;
  /** Arguments that must precede the npm subcommand (the CLI script path). */
  prefix: string[];
}

/**
 * Resolves how to invoke npm on this platform.
 *
 * Windows cannot spawn `npm` directly: it is a `.cmd` shim, and spawning one
 * without a shell is refused. The portable form is the npm CLI script run by the
 * same Node this process uses, which exists in every npm installation that
 * ships with Node.
 */
export function npmProgram(): NpmProgram {
  if (!isWindows()) return { command: "npm", prefix: [] };
  const cli = npmCliScript();
  if (cli !== undefined) return { command: process.execPath, prefix: [cli] };
  return { command: "npm", prefix: [] };
}

/** The npm CLI script beside this Node executable, when it is there. */
export function npmCliScript(): string | undefined {
  const binDir = dirname(process.execPath);
  for (const candidate of [
    join(binDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(binDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    try {
      if (nodeRuntime.statSync(candidate).isFile) return candidate;
    } catch {
      // Not this layout; try the next one.
    }
  }
  return undefined;
}

/**
 * The package name one npm spec refers to, without its version range.
 *
 * `@acme/search@1.2.3` is `@acme/search`, `search@^1.0.0` is `search`, and a
 * bare `search` is itself. It is only used to locate the staged directory; npm
 * remains the authority on what the spec resolves to.
 */
export function npmSpecPackageName(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed === "") return "";
  if (trimmed.startsWith("@")) {
    const slash = trimmed.indexOf("/");
    if (slash < 0) return trimmed;
    const rest = trimmed.slice(slash + 1);
    const at = rest.indexOf("@");
    return at < 0 ? trimmed : trimmed.slice(0, slash + 1 + at);
  }
  const at = trimmed.indexOf("@");
  return at < 0 ? trimmed : trimmed.slice(0, at);
}

/**
 * Reports whether one argument should be treated as an npm specifier.
 *
 * A **directory** that exists on disk is a local package; everything else is
 * offered to npm. A file that exists — a release tarball the user downloaded —
 * is therefore a spec too, because npm installs tarballs as readily as registry
 * versions. This is what makes `opensac plugin install ./my-plugin`,
 * `opensac plugin install ./my-plugin.tgz`, and
 * `opensac plugin install @acme/opensac-search` the same command.
 */
export function looksLikeNpmSpec(
  spec: string,
  exists: (path: string) => boolean,
  isDirectory: (path: string) => boolean = () => true,
): boolean {
  const trimmed = spec.trim();
  if (trimmed === "") return false;
  if (exists(trimmed) && isDirectory(trimmed)) return false;
  return true;
}

/**
 * Installs one npm package spec into a private staging prefix.
 *
 * Never runs install scripts and never writes outside `stageDir`. Throws with
 * npm's own diagnostic when the install fails, so the user sees the registry
 * error rather than a generic one.
 *
 * Synchronous on purpose: this runs inside `opensac plugin install`, a one-shot
 * management command whose only other work is copying the staged package. The
 * alternative — an async host boundary — would push a promise through the whole
 * CLI command surface for a command that has nothing else to do.
 */
export function stagePackageFromNpm(
  spec: string,
  stageDir: string,
): StagedPluginPackage {
  const packageName = npmSpecPackageName(spec);
  if (packageName === "") throw new Error("npm spec is empty");
  nodeRuntime.mkdirSync(stageDir, { recursive: true });
  const npm = npmProgram();
  const result = new nodeRuntime.Command(npm.command, {
    args: [
      ...npm.prefix,
      "install",
      "--prefix",
      stageDir,
      "--no-save",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      spec,
    ],
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  if (!result.success) {
    const detail = decode(result.stderr).trim() || decode(result.stdout).trim();
    throw new Error(
      `npm install ${spec} failed${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  const dir = join(stageDir, "node_modules", packageName);
  try {
    if (!nodeRuntime.statSync(dir).isDirectory) {
      throw new Error(`npm did not install ${packageName}`);
    }
  } catch (err) {
    if (
      err instanceof Error &&
      err.message === `npm did not install ${packageName}`
    ) {
      throw err;
    }
    throw new Error(`npm did not install ${packageName}`);
  }
  return { dir, packageName };
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
