import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { fileURLToPath, isAbsolute, resolve } from "../compat/path.ts";
import process from "node:process";

// Resolves the script a spawned `node` child must run to re-enter this
// program (Core host, knowledge-mcp server, /reload re-exec). In a source
// checkout the given entry exists on disk and is used directly; in the
// published single-file bundle every source entry is inlined into the running
// file, so the running script itself is the re-entry point.
export function nodeReentryScript(sourceEntry: string): string {
  try {
    nodeRuntime.statSync(sourceEntry);
    return sourceEntry;
  } catch {
    // Missing or unreadable source entry: fall back to the running script.
  }
  const running = process.argv[1];
  if (running !== undefined && running !== "") return running;
  return fileURLToPath(import.meta.url);
}

// Module-resolution flags only. A source checkout runs every entry through
// `node --import ./scripts/test/preload.mjs`, and that hook is what transpiles
// the Ink `.tsx` sources: a re-entered child started without it dies with
// `Unknown file extension ".tsx"` on the first TUI import. Deliberately nothing
// else is forwarded, so a parent `--inspect`/`--test`/`--cpu-prof` flag can never
// make the child fight its parent for a port or a profile file.
const REENTRY_EXEC_FLAGS = new Set([
  "--import",
  "--require",
  "--conditions",
  "--loader",
]);

// Flags whose separate value is a module specifier. Path-like values are
// resolved against the process cwd, because children may be spawned with a
// different cwd (an MCP server runs in its session work directory) and a
// relative path would silently miss.
const PATH_TAKING_EXEC_FLAGS = new Set(["--import", "--require", "--loader"]);

function resolveModuleSpecifier(value: string): string {
  // A URL or builtin specifier is already fully qualified.
  if (value.startsWith("file://") || value.startsWith("node:")) return value;
  // A bare package specifier (`tsx`, `@scope/loader`) has to stay bare: Node
  // resolves it from the child's own module paths, and resolving it against
  // this process's cwd would invent a path that does not exist.
  if (!isAbsolute(value) && !value.startsWith(".")) return value;
  return resolve(nodeRuntime.cwd(), value);
}

/** The loader-bearing Node flags this process was started with. */
export function nodeReentryExecArgs(
  execArgs: readonly string[] = process.execArgv,
): string[] {
  const forwarded: string[] = [];
  for (let index = 0; index < execArgs.length; index += 1) {
    const arg = execArgs[index]!;
    const name = arg.split("=")[0]!;
    if (!arg.includes("=") && arg.startsWith("--experimental-")) {
      forwarded.push(arg);
      continue;
    }
    if (!REENTRY_EXEC_FLAGS.has(name)) continue;
    const takesPath = PATH_TAKING_EXEC_FLAGS.has(name);
    const inlineValue = arg.includes("=")
      ? arg.slice(arg.indexOf("=") + 1)
      : "";
    if (inlineValue !== "") {
      forwarded.push(
        takesPath ? `${name}=${resolveModuleSpecifier(inlineValue)}` : arg,
      );
      continue;
    }
    forwarded.push(arg);
    const value = execArgs[index + 1];
    if (value !== undefined && !value.startsWith("-")) {
      forwarded.push(takesPath ? resolveModuleSpecifier(value) : value);
      index += 1;
    }
  }
  return forwarded;
}

/**
 * The complete `node` argument prefix for re-entering this program: the loader
 * flags the current process needs plus the resolved entry script.
 */
export function nodeReentryArgs(
  sourceEntry: string,
  execArgs: readonly string[] = process.execArgv,
): string[] {
  return [...nodeReentryExecArgs(execArgs), nodeReentryScript(sourceEntry)];
}
