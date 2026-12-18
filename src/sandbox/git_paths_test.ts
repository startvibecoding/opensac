import { runtime } from "../platform/runtime.ts";
import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import * as path from "../compat/path.ts";
import {
  contextWithGitScope,
  createBwrapSandbox,
  createMacSandbox,
  gitWritePaths,
  Level,
  protectedGitPaths,
} from "./mod.ts";
import { gitWriteScope, verifiedGitWritePaths } from "./git_paths.ts";
import { test } from "#testing";

function write(dir: string, name: string, text: string): string {
  const file = path.join(dir, name);
  runtime.mkdirSync(path.dirname(file), { recursive: true });
  runtime.writeTextFileSync(file, text);
  return file;
}

function worktreeFixture(): {
  worktree: string;
  gitDir: string;
  metadata: string;
  common: string;
} {
  const repo = runtime.realPathSync(runtime.makeTempDirSync());
  const gitDir = path.join(repo, ".git");
  const metadata = path.join(gitDir, "worktrees", "wt");
  const worktree = runtime.realPathSync(runtime.makeTempDirSync());
  runtime.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  runtime.mkdirSync(path.join(gitDir, "refs"), { recursive: true });
  runtime.mkdirSync(path.join(gitDir, "logs"), { recursive: true });
  write(worktree, ".git", `gitdir: ${metadata}\n`);
  write(metadata, "commondir", "../..\n");
  write(metadata, "gitdir", `${path.join(worktree, ".git")}\n`);
  write(gitDir, "config", "[core]\n\trepositoryformatversion = 0\n");
  write(gitDir, "packed-refs", "# pack-refs with: peeled fully-peeled\n");
  return { worktree, gitDir, metadata, common: gitDir };
}

test("gitWritePaths keeps a missing .git entry for direct execution", () => {
  const project = runtime.makeTempDirSync();
  assertEquals(gitWritePaths(project), [path.join(project, ".git")]);
});

test("gitWritePaths fails closed when .git cannot be inspected", () => {
  if (process.getuid?.() === 0) return;
  const parent = runtime.makeTempDirSync();
  runtime.mkdirSync(path.join(parent, ".git"));
  runtime.chmodSync(parent, 0o000);
  try {
    assertThrows(() => gitWritePaths(parent));
  } finally {
    runtime.chmodSync(parent, 0o700);
  }
});

test("gitWritePaths rejects unregistered worktree metadata", () => {
  const project = runtime.makeTempDirSync();
  const external = runtime.makeTempDirSync();
  write(project, ".git", `gitdir: ${external}\n`);
  assertThrows(() => gitWritePaths(project));
});

test("gitWritePaths includes worktree metadata and shared Git write paths", () => {
  const { worktree, gitDir, metadata } = worktreeFixture();
  const paths = gitWritePaths(worktree);
  for (const expected of [
    metadata,
    path.join(gitDir, "config"),
    path.join(gitDir, "packed-refs"),
    path.join(gitDir, "objects"),
    path.join(gitDir, "refs"),
    path.join(gitDir, "logs"),
  ]) {
    assert(paths.includes(expected), `missing ${expected}`);
  }
});

test("gitWritePaths only tolerates a missing logs directory", () => {
  const { worktree, gitDir, metadata } = worktreeFixture();
  runtime.removeSync(path.join(gitDir, "logs"), { recursive: true });
  assert(gitWritePaths(worktree).includes(metadata));
  runtime.removeSync(path.join(gitDir, "refs"), { recursive: true });
  assertThrows(() => gitWritePaths(worktree));
});

test("verifiedGitWritePaths rejects denied-path conflicts", () => {
  const project = runtime.makeTempDirSync();
  runtime.mkdirSync(path.join(project, ".git"));
  const scope = gitWriteScope(project, []);
  assert(scope.includes(".git"));
  assertThrows(
    () => verifiedGitWritePaths(project, [path.join(project, ".git")]),
    /conflicts with a denied path/,
  );
});

test("protectedGitPaths includes the linked worktree common directory", () => {
  const { worktree, gitDir, metadata } = worktreeFixture();
  const paths = protectedGitPaths(worktree);
  assert(paths.includes(path.join(worktree, ".git")));
  assert(paths.includes(metadata));
  assert(paths.includes(gitDir));
});

test("bwrap validates the approved Git write scope and honors denied paths", () => {
  const project = runtime.makeTempDirSync();
  runtime.mkdirSync(path.join(project, ".git"));
  const sb = createBwrapSandbox(project, Level.Standard, { protectGit: true });
  const scope = sb.gitWriteScope();
  const signal = new AbortController().signal;
  assertThrows(
    () =>
      sb.wrapCommandWithGitAccess(signal, "/bin/sh", "git status", {
        workDir: project,
      }),
    /scope changed after approval/,
  );
  assertThrows(
    () =>
      sb.wrapCommandWithGitAccess(
        contextWithGitScope(signal, "wrong-scope"),
        "/bin/sh",
        "git add .",
        { workDir: project },
      ),
    /scope changed after approval/,
  );
  const spec = sb.wrapCommandWithGitAccess(
    contextWithGitScope(signal, scope),
    "/bin/sh",
    "git add .",
    { workDir: project },
  );
  const gitPath = path.join(project, ".git");
  const hasBind = (kind: string): boolean =>
    spec.args.some(
      (arg, index) =>
        arg === kind &&
        spec.args[index + 1] === gitPath &&
        spec.args[index + 2] === gitPath,
    );
  assert(hasBind("--bind"), "missing explicit writable .git bind");
  assert(!hasBind("--ro-bind"), ".git was bound read-only");

  const denied = createBwrapSandbox(project, Level.Standard, {
    protectGit: true,
    deniedPaths: [gitPath],
  });
  assertThrows(() => denied.gitWriteScope(), /conflicts with a denied path/);
});

test("mac validates the approved Git write scope and grants worktree paths", () => {
  const { worktree, metadata, gitDir } = worktreeFixture();
  const sb = createMacSandbox(worktree, Level.Standard, { protectGit: true });
  const scope = sb.gitWriteScope();
  const signal = new AbortController().signal;
  assertThrows(
    () =>
      sb.wrapCommandWithGitAccess(signal, "/bin/sh", "git add .", {
        workDir: worktree,
      }),
    /scope changed after approval/,
  );
  assertThrows(
    () =>
      sb.wrapCommandWithGitAccess(
        contextWithGitScope(signal, "wrong-scope"),
        "/bin/sh",
        "git add .",
        { workDir: worktree },
      ),
    /scope changed after approval/,
  );
  const spec = sb.wrapCommandWithGitAccess(
    contextWithGitScope(signal, scope),
    "/bin/sh",
    "git add .",
    { workDir: worktree },
  );
  const profilePath = spec.args[1];
  assert(profilePath !== undefined);
  const profile = runtime.readTextFileSync(profilePath);
  try {
    assert(profile.includes(metadata), "profile missing worktree metadata");
    assert(profile.includes(path.join(gitDir, "objects")));
    assert(!profile.includes("(deny file-write*"));
  } finally {
    spec.cleanup?.();
  }

  const denied = createMacSandbox(worktree, Level.Standard, {
    protectGit: true,
    deniedPaths: [metadata],
  });
  assertThrows(() => denied.gitWriteScope(), /conflicts with a denied path/);
});
