//
// The Go tool delegates to the `go-ripgrep` SDK. This port reuses the ported
// `globset.ts`/`ignore.ts` for the `include` filter and ignore handling and
// runs a native per-line regex search (falling back to a literal substring
// search when the regex is invalid). Go's concurrent worker pool maps to a
// sequential async traversal that awaits directory scans and file reads so a
// long search cannot freeze the single-threaded runtime. Oversized files are
// skipped instead of being buffered whole into memory. This is registered as
// a deliberate deviation from the external SDK dependency.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import type { DirEntry } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { compileUserRegExp } from "../util/regex.ts";
import {
  createUserRegExpMatcher,
  RegExpMatchTimeoutError,
  type UserRegExpMatcher,
} from "../util/regex_match.ts";
import { GlobSet } from "./globset.ts";
import { IgnoreStack } from "./ignore.ts";
import {
  createTextToolResult,
  type Registry,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const maxGrepOutputBytes = 200000;
/** Files larger than this are skipped: the scan buffers whole files. */
const maxGrepFileBytes = 16 * 1024 * 1024;

/** Options for {@link GrepTool}. */
export interface GrepToolOptions {
  /** Wall-clock budget for one worker match request (tests use small values). */
  matchTimeoutMs?: number;
}

/** Searches file contents using regex patterns. */
export class GrepTool implements Tool {
  #registry: Registry;
  #matchTimeoutMs: number | undefined;

  constructor(r: Registry, options: GrepToolOptions = {}) {
    this.#registry = r;
    this.#matchTimeoutMs = options.matchTimeoutMs;
  }

  name(): string {
    return "grep";
  }

  description(): string {
    return "Search file contents using regex patterns. Returns matching lines with file paths and line numbers. If the pattern is an invalid or unsafe regex, it automatically falls back to a literal search. Use for finding code patterns, function definitions, etc. Files over 16MB are skipped.";
  }

  promptSnippet(): string {
    return "Search file contents for patterns (preferred for code search, respects .gitignore)";
  }

  promptGuidelines(): string[] {
    return [];
  }

  parameters(): unknown {
    return {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description:
            "Regex pattern to search for. Invalid or unsafe regex patterns automatically fall back to literal search.",
        },
        path: {
          type: "string",
          description:
            "Directory or file to search in (default: current directory)",
        },
        include: {
          type: "string",
          description: "File pattern to include (e.g. '*.go')",
        },
        maxResults: {
          type: "integer",
          description: "Maximum number of results (default 100)",
        },
      },
      required: ["pattern"],
    };
  }

  async execute(
    ctx: ToolContext,
    params: Record<string, unknown>,
  ): Promise<ToolResult> {
    throwIfAborted(ctx.signal);
    const pattern =
      typeof params["pattern"] === "string"
        ? (params["pattern"] as string)
        : "";
    if (pattern === "") {
      throw new Error("pattern is required");
    }

    let searchPath = this.#registry.getWorkDir();
    const pv = params["path"];
    if (typeof pv === "string" && pv !== "") {
      try {
        searchPath = this.#registry.resolveToolPath(ctx, pv, false);
      } catch (err) {
        throw new Error(`invalid path: ${messageOf(err)}`);
      }
    }
    try {
      nodeRuntime.statSync(searchPath);
    } catch (err) {
      throw new Error(`invalid path: ${messageOf(err)}`);
    }

    const include =
      typeof params["include"] === "string"
        ? (params["include"] as string)
        : "";
    let maxResults = 100;
    const rv = params["maxResults"];
    if (typeof rv === "number" && Number.isFinite(rv) && rv > 0) {
      maxResults = Math.max(1, Math.trunc(rv));
    }

    const createMatcher = (source: string): UserRegExpMatcher =>
      createUserRegExpMatcher(source, "", {
        timeoutMs: this.#matchTimeoutMs,
        signal: ctx.signal,
      });

    let matcher: UserRegExpMatcher;
    let fallbackNote: string | null = null;
    try {
      compileUserRegExp(pattern);
      matcher = createMatcher(pattern);
    } catch {
      // Literal fallback: an escaped literal has no quantifiers, so matching it
      // cannot backtrack. It runs in the same bounded worker for one uniform
      // code path (and one chunked yield cadence) across both modes.
      let literalSource: string;
      try {
        literalSource = escapeRegExp(pattern);
        new RegExp(literalSource);
      } catch (err) {
        throw new Error(`grep search failed: ${messageOf(err)}`);
      }
      fallbackNote = "(invalid regex; fell back to literal search)";
      matcher = createMatcher(literalSource);
    }

    let includeGlob: GlobSet | null = null;
    if (include !== "") {
      try {
        includeGlob = GlobSet.newGlobSet([include]);
      } catch (err) {
        matcher.close();
        throw new Error(`grep search failed: ${messageOf(err)}`);
      }
    }

    const accessible = (target: string): boolean =>
      this.#registry.checkFileAccess(ctx, target, false) === undefined;
    let scan: GrepScan;
    try {
      scan = await scanGrepFiles(
        walkGrepFiles(searchPath, includeGlob, ctx.signal, accessible),
        (lines, remaining) => matcher.match(lines, remaining),
        maxResults,
        ctx.signal,
      );
    } catch (err) {
      if (!(err instanceof RegExpMatchTimeoutError)) throw err;
      // A pattern that survived the shape screen still timed out in the
      // bounded worker: restart the whole scan literally so results from the
      // two modes never mix.
      fallbackNote = "(regex matching timed out; fell back to literal search)";
      matcher.close();
      matcher = createMatcher(escapeRegExp(pattern));
      scan = await scanGrepFiles(
        walkGrepFiles(searchPath, includeGlob, ctx.signal, accessible),
        (lines, remaining) => matcher.match(lines, remaining),
        maxResults,
        ctx.signal,
      );
    } finally {
      matcher.close();
    }

    const skippedNote =
      scan.skipped > 0
        ? `\n... (skipped ${scan.skipped} files over ${Math.floor(
            maxGrepFileBytes / (1024 * 1024),
          )}MB)`
        : "";
    if (scan.lines.length === 0 && scan.truncatedBy === null) {
      const empty = "(no matches found)" + skippedNote;
      return createTextToolResult(
        fallbackNote === null ? empty : `${fallbackNote}\n${empty}`,
      );
    }

    let output = scan.lines.join("\n");
    if (fallbackNote !== null) output = `${fallbackNote}\n` + output;
    if (scan.truncatedBy === "results") {
      output += `\n... (truncated, showing first ${maxResults} results)`;
    } else if (scan.truncatedBy === "bytes") {
      output += `\n... (truncated at ${maxGrepOutputBytes} bytes)`;
    }
    output += skippedNote;

    return createTextToolResult(output);
  }
}

interface GrepScan {
  lines: string[];
  count: number;
  truncatedBy: "results" | "bytes" | null;
  skipped: number;
}

/**
 * Streams files through the content scan so reaching a result or byte limit
 * also stops directory traversal. Matching happens in batches so the worker
 * request cadence doubles as the event-loop yield cadence.
 */
async function scanGrepFiles(
  files: AsyncIterable<GrepFile>,
  matchLines: (lines: string[], remaining: number) => Promise<number[]>,
  maxResults: number,
  signal: AbortSignal | undefined,
): Promise<GrepScan> {
  const scan: GrepScan = {
    lines: [],
    count: 0,
    truncatedBy: null,
    skipped: 0,
  };
  const encoder = new TextEncoder();
  let bytesUsed = 0;
  for await (const file of files) {
    throwIfAborted(signal);
    let info: Awaited<ReturnType<typeof nodeRuntime.stat>>;
    try {
      info = await nodeRuntime.stat(file.path);
    } catch {
      continue;
    }
    throwIfAborted(signal);
    if (!info.isFile) continue;
    if (info.size > maxGrepFileBytes) {
      scan.skipped++;
      continue;
    }
    let data: Uint8Array;
    try {
      data = await nodeRuntime.readFile(file.path);
    } catch {
      continue;
    }
    throwIfAborted(signal);
    if (data.includes(0)) continue;
    const text = new TextDecoder().decode(data);
    const fileLines = text.split("\n").map((line) => line.replace(/\r$/, ""));
    throwIfAborted(signal);
    const matched = await matchLines(fileLines, maxResults - scan.count);
    throwIfAborted(signal);
    for (const i of matched) {
      throwIfAborted(signal);
      const out = `${file.path}:${i + 1}:${fileLines[i]}`;
      const outBytes =
        encoder.encode(out).length + (scan.lines.length > 0 ? 1 : 0);
      if (bytesUsed + outBytes > maxGrepOutputBytes) {
        scan.truncatedBy = "bytes";
        break;
      }
      scan.lines.push(out);
      bytesUsed += outBytes;
      scan.count++;
      if (scan.count >= maxResults) {
        scan.truncatedBy = "results";
        break;
      }
    }
    if (scan.truncatedBy !== null) break;
  }
  return scan;
}

interface GrepFile {
  path: string;
  rel: string;
}

async function* walkGrepFiles(
  root: string,
  includeGlob: GlobSet | null,
  signal: AbortSignal | undefined,
  allow?: (target: string) => boolean,
): AsyncGenerator<GrepFile> {
  throwIfAborted(signal);
  const info = nodeRuntime.lstatSync(root);
  if (!info.isDirectory) {
    if (
      (allow === undefined || allow(root)) &&
      shouldIncludeGrepPath(root, path.basename(root), includeGlob)
    ) {
      yield { path: root, rel: path.basename(root) };
    }
    return;
  }

  const stack = new IgnoreStack(false, false, 0);
  stack.loadBaseRules(root);
  yield* walkGrepDir(root, root, stack, includeGlob, signal, allow);
}

async function* walkGrepDir(
  root: string,
  dir: string,
  stack: IgnoreStack,
  includeGlob: GlobSet | null,
  signal: AbortSignal | undefined,
  allow?: (target: string) => boolean,
): AsyncGenerator<GrepFile> {
  throwIfAborted(signal);
  stack.push(dir);
  try {
    const entries: DirEntry[] = [];
    for await (const entry of nodeRuntime.readDir(dir)) {
      throwIfAborted(signal);
      entries.push(entry);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      throwIfAborted(signal);
      const full = path.join(dir, entry.name);
      const isDir = entry.isDirectory;
      if (allow !== undefined && !allow(full)) continue;
      if (stack.isIgnored(full, isDir)) continue;
      if (isDir) {
        yield* walkGrepDir(
          root,
          full,
          stack.clone(),
          includeGlob,
          signal,
          allow,
        );
        continue;
      }
      let rel: string;
      try {
        rel = path.relative(root, full);
      } catch {
        rel = path.basename(full);
      }
      if (shouldIncludeGrepPath(full, rel, includeGlob)) {
        yield { path: full, rel };
      }
    }
  } catch (err) {
    // Unreadable directories are skipped; cancellation must still escape.
    throwIfAborted(signal);
    if (!isFileSystemError(err)) throw err;
  } finally {
    stack.pop();
  }
}

function shouldIncludeGrepPath(
  _p: string,
  rel: string,
  includeGlob: GlobSet | null,
): boolean {
  if (includeGlob === null) return true;
  return !includeGlob.matchGlobFilter(rel.replaceAll("\\", "/"));
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  const error = new Error("grep search aborted");
  error.name = "AbortError";
  throw error;
}

function isFileSystemError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code !== undefined &&
    /^(EACCES|EPERM|ENOENT|ENOTDIR|EIO|EMFILE|ENFILE)$/.test(code)
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
