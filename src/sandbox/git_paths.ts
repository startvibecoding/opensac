import { runtime } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { canonicalSandboxPath, pathsOverlap } from "./policy.ts";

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
  let resolvedDir: string | undefined;
  try {
    resolvedDir = canonicalSandboxPath(gitDir);
    paths.push(resolvedDir);
  } catch {
    // Keep the unresolved entry when the target cannot be canonicalized.
  }
  if (resolvedDir !== undefined) {
    try {
      let common = runtime
        .readTextFileSync(path.join(resolvedDir, "commondir"))
        .trim();
      if (common !== "") {
        if (!path.isAbsolute(common)) {
          common = path.join(resolvedDir, common);
        }
        paths.push(canonicalSandboxPath(common));
      }
    } catch {
      // A missing or unreadable commondir keeps the entry/gitdir protections.
    }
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
  let entryInfo: ReturnType<typeof runtime.lstatSync>;
  try {
    entryInfo = runtime.lstatSync(entry);
  } catch (err) {
    if (err instanceof runtime.errors.NotFound) return [entry];
    throw new Error(`invalid Git metadata entry ${JSON.stringify(entry)}`);
  }
  if (entryInfo.isDirectory) return [entry];
  if (!entryInfo.isFile) {
    throw new Error(`invalid Git metadata entry ${JSON.stringify(entry)}`);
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
  if (backlink !== canonicalSandboxPath(entry)) {
    throw new Error(
      `Git worktree registration does not match ${JSON.stringify(entry)}`,
    );
  }
  const paths = [dir];
  for (const name of ["config", "packed-refs"]) {
    const target = path.join(common, name);
    let info: ReturnType<typeof runtime.lstatSync>;
    try {
      info = runtime.lstatSync(target);
    } catch (err) {
      if (err instanceof runtime.errors.NotFound) continue;
      throw new Error(`invalid Git shared file ${JSON.stringify(target)}`);
    }
    if (!info.isFile) {
      throw new Error(`invalid Git shared file ${JSON.stringify(target)}`);
    }
    paths.push(target);
  }
  for (const name of ["objects", "refs", "logs"]) {
    const shared = path.join(common, name);
    let info: ReturnType<typeof runtime.lstatSync>;
    try {
      info = runtime.lstatSync(shared);
    } catch (err) {
      if (name === "logs" && err instanceof runtime.errors.NotFound) continue;
      throw new Error(`invalid Git shared directory ${JSON.stringify(shared)}`);
    }
    if (!info.isDirectory) {
      throw new Error(`invalid Git shared directory ${JSON.stringify(shared)}`);
    }
    paths.push(shared);
  }
  return paths;
}

/**
 * Returns the verified Git write paths only when none of them overlap an
 * explicitly denied path. A denied path always wins over the one-shot grant.
 */
export function verifiedGitWritePaths(
  projectDir: string,
  deniedPaths: readonly string[] | undefined,
): string[] {
  const paths = gitWritePaths(projectDir);
  const entry = path.join(projectDir, ".git");
  for (const denied of deniedPaths ?? []) {
    const cleanDenied = path.normalize(denied);
    for (const candidate of [...paths, entry]) {
      if (pathsOverlap(cleanDenied, path.normalize(candidate))) {
        throw new Error("Git access conflicts with a denied path");
      }
    }
  }
  return paths;
}

/** Produces the canonical JSON scope string for one approved Git write. */
export function gitWriteScope(
  projectDir: string,
  deniedPaths: readonly string[] | undefined,
): string {
  return JSON.stringify(verifiedGitWritePaths(projectDir, deniedPaths));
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
