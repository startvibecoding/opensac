import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { fileURLToPath } from "../compat/path.ts";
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
