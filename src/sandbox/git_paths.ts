import { runtime } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { canonicalSandboxPath } from "./policy.ts";

/**
 * Resolves the project Git metadata directory. A worktree's `.git` is often a
 * file containing `gitdir: <path>` rather than a directory.
 */
export function protectedGitPaths(projectDir: string): string[] {
  const gitEntry = path.join(projectDir, ".git");
  const paths: string[] = [gitEntry];

  let text = "";
  try {
    text = runtime.readTextFileSync(gitEntry).trim();
  } catch {
    return paths;
  }
  if (!text.toLowerCase().startsWith("gitdir:")) {
    return paths;
  }
  let gitDir = text.slice("gitdir:".length).trim();
  if (!path.isAbsolute(gitDir)) {
    gitDir = path.join(projectDir, gitDir);
  }
  try {
    paths.push(canonicalSandboxPath(gitDir));
  } catch {
    // Keep the unresolved entry when the target cannot be canonicalized.
  }
  return uniquePaths(paths);
}

function gitPointer(target: string, prefix: string): string {
  let info: ReturnType<typeof runtime.lstatSync>;
  try {
    info = runtime.lstatSync(target);
  } catch {
    throw new Error(`invalid Git metadata file ${JSON.stringify(target)}`);
  }
  if (!info.isFile || info.size > 8192) {
    throw new Error(`invalid Git metadata file ${JSON.stringify(target)}`);
  }
  const data = runtime.readTextFileSync(target);
  if (new TextEncoder().encode(data).length > 8192) {
    throw new Error(`invalid Git metadata file ${JSON.stringify(target)}`);
  }
  const trimmed = data.trim();
  if (!trimmed.startsWith(prefix)) {
    throw new Error(`invalid Git pointer ${JSON.stringify(target)}`);
  }
  let value = trimmed.slice(prefix.length).trim();
  if (value === "" || /[\r\n\0]/.test(value)) {
    throw new Error(`invalid Git pointer ${JSON.stringify(target)}`);
  }
  if (!path.isAbsolute(value)) {
    value = path.join(path.dirname(target), value);
  }
  return runtime.realPathSync(value);
}

/**
 * Resolves the exact Git metadata paths an approved one-shot write may touch.
 * Linked worktrees are verified through their registration backlinks so an
 * arbitrary external directory cannot be granted.
 */
export function gitWritePaths(projectDir: string): string[] {
  const entry = path.join(projectDir, ".git");
  try {
    const info = runtime.lstatSync(entry);
    if (info.isDirectory) return [entry];
  } catch {
    return [entry];
  }
  const dir = gitPointer(entry, "gitdir:");
  const common = gitPointer(path.join(dir, "commondir"), "");
  if (
    path.basename(common) !== ".git" ||
    path.dirname(dir) !== path.join(common, "worktrees")
  ) {
    throw new Error(
      `cannot verify Git common directory for ${JSON.stringify(entry)}`,
    );
  }
  const backlink = gitPointer(path.join(dir, "gitdir"), "");
  if (backlink !== entry) {
    throw new Error(
      `Git worktree registration does not match ${JSON.stringify(entry)}`,
    );
  }
  const paths = [dir];
  for (const name of ["objects", "refs", "logs"]) {
    const shared = path.join(common, name);
    if (name === "logs") {
      try {
        runtime.lstatSync(shared);
      } catch {
        continue;
      }
    }
    let info: ReturnType<typeof runtime.lstatSync>;
    try {
      info = runtime.lstatSync(shared);
    } catch {
      throw new Error(`invalid Git shared directory ${JSON.stringify(shared)}`);
    }
    if (!info.isDirectory) {
      throw new Error(`invalid Git shared directory ${JSON.stringify(shared)}`);
    }
    paths.push(shared);
  }
  return paths;
}

/** Removes duplicate (after cleaning) paths while preserving order. */
export function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const clean = path.normalize(p);
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}
