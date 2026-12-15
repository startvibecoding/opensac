// Black-box verification of the *packed* opensac artifact.
//
// The source test suite proves internal contracts; it cannot prove that the
// thing a user installs runs. This script installs the tarball produced by
// `npm run pack:node` into a throwaway npm prefix and then drives the installed
// CLI exactly like a user would: version, doctor, plugin lifecycle, `web`, and
// the ACP stdio bridge (standalone, so no shared Core is touched).
//
// Every step runs with a temporary `OPENSAC_DIR` and working directory; nothing
// in the developer's real config is read or written. Exit code 0 means the
// artifact is usable; any failed step prints the diagnosis and exits 1.
//
// Run after packing: `npm run smoke:installed` (or `make node-verify`).

import { runtime } from "../src/platform/runtime.ts";
import { dirname, fromFileUrl, join, resolve } from "../src/compat/path.ts";

const repoDir = resolve(dirname(fromFileUrl(import.meta.url)), "..");
const distDir = join(repoDir, "dist", "node");
const packDir = join(repoDir, "dist", "npm");

/** One failed check; the message is the entire diagnosis. */
function fail(message: string): never {
  throw new Error(message);
}

/** Asserts one condition with a user-actionable message. */
function expect(condition: boolean, message: string): asserts condition {
  if (!condition) fail(message);
}

function step(label: string): void {
  console.log(`\n- ${label}`);
}

function ok(label: string): void {
  console.log(`  ok  ${label}`);
}

function decode(bytes: unknown): string {
  return bytes instanceof Uint8Array
    ? new TextDecoder().decode(bytes)
    : String(bytes ?? "");
}

function exists(path: string): boolean {
  try {
    return runtime.statSync(path).isFile === true;
  } catch {
    return false;
  }
}

function mtimeOf(path: string): number {
  try {
    return runtime.statSync(path).mtime?.getTime() ?? 0;
  } catch {
    return 0;
  }
}

async function readAll(stream: unknown): Promise<Uint8Array> {
  if (stream === null || stream === undefined) return new Uint8Array(0);
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** The npm executable, which is a `.cmd` shim on Windows. */
function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

/** A temporary directory tree owned by this run. */
interface Paths {
  root: string;
  prefix: string;
  config: string;
  acpConfig: string;
  workDir: string;
}

function makePaths(): Paths {
  const root = runtime.makeTempDirSync({ prefix: "opensac-smoke-" });
  const paths: Paths = {
    root,
    prefix: join(root, "prefix"),
    config: join(root, "config"),
    acpConfig: join(root, "acp-config"),
    workDir: join(root, "work"),
  };
  for (const dir of [
    paths.prefix,
    paths.config,
    paths.acpConfig,
    paths.workDir,
  ]) {
    runtime.mkdirSync(dir, { recursive: true });
  }
  // The Core uses an ephemeral port in the smoke, so it can never collide with
  // a Core the developer already has running.
  for (const dir of [paths.config, paths.acpConfig]) {
    runtime.writeTextFileSync(
      join(dir, "settings.json"),
      `${JSON.stringify({ core: { port: 0 } }, null, 2)}\n`,
    );
  }
  return paths;
}

/** The packed artifact this run verifies (see `scripts/pack_node.ts`). */
function findTarball(packageName: string, version: string): string {
  // `npm pack` names a scoped tarball after the whole package name with the
  // leading `@` dropped and `/` replaced by `-`: `@owner/pkg` becomes
  // `owner-pkg-<version>.tgz`. Stripping the scope here would look for a file
  // npm never writes.
  const base = packageName.replace(/^@/, "").replaceAll("/", "-");
  const expected = join(packDir, `${base}-${version}.tgz`);
  expect(
    exists(expected),
    `no packed artifact at ${expected}. Run \`npm run pack:node\` first.`,
  );
  const bundle = join(distDir, "bin", "opensac.js");
  expect(
    exists(bundle),
    `${bundle} is missing. Run \`npm run build:node\` first.`,
  );
  expect(
    mtimeOf(expected) >= mtimeOf(bundle),
    `${expected} is older than ${bundle}; the tarball does not match the build. ` +
      "Run `npm run pack:node` again.",
  );
  return expected;
}

/** Installs the tarball into the throwaway prefix. */
async function installTarball(tarball: string, paths: Paths): Promise<void> {
  step(`installing ${tarball}`);
  const child = new runtime.Command(npmCommand(), {
    args: [
      "install",
      "--prefix",
      paths.prefix,
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--loglevel",
      "error",
      tarball,
    ],
    cwd: repoDir,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(300_000),
  }).spawn();
  const [stdout, stderr, status] = await Promise.all([
    readAll(child.stdout),
    readAll(child.stderr),
    child.status,
  ]);
  expect(
    status.success,
    `npm install failed (${String(status.code)}):\n${decode(stderr) || decode(stdout)}`,
  );
  ok("installed the packed tarball");
}

/** The installed CLI's bundle path, resolved from the package's own `bin`. */
function installedBin(prefix: string, packageName: string): string {
  const packageDir = join(prefix, "node_modules", packageName);
  expect(
    exists(join(packageDir, "package.json")),
    `the tarball did not install ${packageName} into ${packageDir}`,
  );
  const manifest = JSON.parse(
    runtime.readTextFileSync(join(packageDir, "package.json")),
  ) as { bin?: string | Record<string, string> };
  const bin =
    typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["opensac"];
  expect(
    typeof bin === "string" && bin !== "",
    "the installed package does not declare an `opensac` bin entry",
  );
  const binPath = join(packageDir, bin);
  expect(
    exists(binPath),
    `the installed package's declared bin does not exist: ${binPath}`,
  );
  return binPath;
}

interface RunContext {
  bin: string;
  configDir: string;
  workDir: string;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one installed CLI command and returns its captured streams. */
async function runCli(
  ctx: RunContext,
  args: string[],
  timeoutMs = 120_000,
): Promise<CliResult> {
  const child = new runtime.Command(process.execPath, {
    args: [ctx.bin, ...args],
    cwd: ctx.workDir,
    env: { OPENSAC_DIR: ctx.configDir, NO_COLOR: "1", CI: "1" },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeoutMs),
  }).spawn();
  const [stdout, stderr, status] = await Promise.all([
    readAll(child.stdout),
    readAll(child.stderr),
    child.status,
  ]);
  return {
    code: status.code,
    stdout: decode(stdout).trim(),
    stderr: decode(stderr).trim(),
  };
}

/** Parses the single JSON document a `--json` command prints. */
function parseJson<T>(result: CliResult, what: string): T {
  expect(
    result.code === 0,
    `${what} exited ${String(result.code)}: ${result.stderr || result.stdout}`,
  );
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    fail(
      `${what} did not print one JSON document:\n${result.stdout}\n${result.stderr}`,
    );
  }
}

async function checkVersion(ctx: RunContext, version: string): Promise<void> {
  step("opensac --version");
  const result = await runCli(ctx, ["--version"], 30_000);
  expect(
    result.code === 0,
    `--version exited ${String(result.code)}: ${result.stderr}`,
  );
  expect(
    result.stdout.includes(version),
    `--version printed ${JSON.stringify(result.stdout)}; expected ${version}`,
  );
  ok(`reports the installed version ${version}`);
}

async function checkDoctor(ctx: RunContext, version: string): Promise<void> {
  step("opensac doctor --json");
  const result = await runCli(ctx, ["doctor", "--json"], 120_000);
  const report = parseJson<{ ok: boolean; version: string; checks: unknown[] }>(
    result,
    "doctor",
  );
  expect(
    Array.isArray(report.checks) && report.checks.length > 0,
    "doctor returned no checks",
  );
  expect(
    report.checks.some(
      (check) =>
        typeof check === "object" &&
        check !== null &&
        (check as Record<string, unknown>)["id"] === "cli" &&
        (check as Record<string, unknown>)["detail"] === version,
    ),
    `doctor did not report the CLI version ${version}: ${JSON.stringify(report.checks)}`,
  );
  ok(`diagnosed ${String(report.checks.length)} environment checks`);
}

interface PluginRow {
  id: string;
  source: string;
  trusted: boolean;
}

async function checkBuiltinProjection(ctx: RunContext): Promise<void> {
  step("opensac plugin list --json (built-in layer)");
  const listed = parseJson<{ plugins: PluginRow[] }>(
    await runCli(ctx, ["plugin", "list", "--json"], 120_000),
    "plugin list",
  );
  expect(
    listed.plugins.some(
      (row) => row.id === "builtin:core-tools" && row.source === "builtin",
    ),
    "plugin list did not project the compiled-in capabilities",
  );
  ok(`projected ${String(listed.plugins.length)} plugin rows`);
}

/** Writes one out-of-tree plugin package that only uses the public contract. */
function writeFixturePlugin(dir: string, id: string): void {
  runtime.mkdirSync(dir, { recursive: true });
  runtime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "opensac-smoke-plugin",
        version: "1.0.0",
        type: "module",
        opensac: {
          id,
          entry: "./plugin.mjs",
          apiVersion: 1,
          contributes: ["tools", "hooks", "events"],
          hooks: ["beforeToolCall"],
        },
      },
      null,
      2,
    )}\n`,
  );
  runtime.writeTextFileSync(
    join(dir, "plugin.mjs"),
    [
      "export function register(ctx) {",
      "  ctx.hooks.contribute('beforeToolCall', {",
      "    id: 'smoke',",
      "    run: () => undefined,",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
}

async function checkPluginLifecycle(
  ctx: RunContext,
  paths: Paths,
): Promise<void> {
  const id = "acme.smoke";
  const fixture = join(paths.root, "fixture-plugin");
  writeFixturePlugin(fixture, id);

  step("opensac plugin install/list/remove (out-of-tree package)");
  const installed = parseJson<{ installed: string }>(
    await runCli(ctx, ["plugin", "install", fixture, "--json"], 180_000),
    "plugin install",
  );
  expect(
    installed.installed === id,
    `plugin install reported ${JSON.stringify(installed.installed)}`,
  );

  const listed = parseJson<{ plugins: PluginRow[] }>(
    await runCli(ctx, ["plugin", "list", "--json"], 120_000),
    "plugin list after install",
  );
  const row = listed.plugins.find((entry) => entry.id === id);
  expect(row !== undefined, "the installed package is not listed");
  expect(row.trusted, "plugin install must grant trust");

  const removed = await runCli(
    ctx,
    ["plugin", "remove", id, "--json"],
    120_000,
  );
  expect(
    removed.code === 0,
    `plugin remove exited ${String(removed.code)}: ${removed.stderr}`,
  );
  const after = parseJson<{ plugins: PluginRow[] }>(
    await runCli(ctx, ["plugin", "list", "--json"], 120_000),
    "plugin list after remove",
  );
  expect(
    !after.plugins.some((entry) => entry.id === id),
    "plugin remove left the package in the list",
  );
  ok("install, trust, list, and remove all work through the installed CLI");
}

/** Reads newline-delimited output with a per-read deadline. */
class LineReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = "";
  #closed = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  /** Returns the next non-empty line, or throws on EOF/timeout. */
  async next(timeoutMs: number): Promise<string> {
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.#buffer.slice(0, newline).trim();
        this.#buffer = this.#buffer.slice(newline + 1);
        if (line !== "") return line;
        continue;
      }
      if (this.#closed) fail("the child process closed its output stream");
      const chunk = await this.#read(timeoutMs);
      if (chunk === undefined) {
        this.#closed = true;
        continue;
      }
      this.#buffer += this.#decoder.decode(chunk, { stream: true });
    }
  }

  async #read(timeoutMs: number): Promise<Uint8Array | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no output within ${String(timeoutMs)}ms`)),
        timeoutMs,
      );
      timer.unref?.();
    });
    try {
      const { done, value } = await Promise.race([
        this.#reader.read(),
        deadline,
      ]);
      return done ? undefined : value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/** Writes one JSON-RPC request and awaits its matching response. */
async function rpcRequest(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  reader: LineReader,
  id: number,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  await writer.write(
    new TextEncoder().encode(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    ),
  );
  for (;;) {
    const line = await reader.next(timeoutMs);
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (message["id"] !== id) continue;
    const error = message["error"];
    expect(error === undefined, `${method} failed: ${JSON.stringify(error)}`);
    const result = message["result"];
    expect(
      typeof result === "object" && result !== null,
      `${method} returned no result object: ${line}`,
    );
    return result as Record<string, unknown>;
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined
    ? error.message
    : `${error.message} (${errorText(cause)})`;
}

function isConnectionRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || current === undefined) return false;
    const code = (current as { code?: unknown }).code;
    if (code === "ECONNREFUSED" || code === "ECONNRESET") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

async function fetchOk(url: URL, what: string): Promise<Response> {
  // A just-printed URL can race the OS accept queue; retry a refused connect
  // for a few seconds instead of failing a healthy server.
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      if (isConnectionRefused(error) && attempt < 20) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      return fail(`${what} ${url.href} failed: ${errorText(error)}`);
    }
    if (!response.ok) {
      fail(
        `${what} returned HTTP ${String(response.status)}: ${await response.text()}`,
      );
    }
    return response;
  }
}

/** Waits for a spawned child to exit, killing it if it does not. */
async function waitForExit(
  child: { status: Promise<{ code: number; signal: string | null }> },
  timeoutMs: number,
): Promise<{ code: number; signal: string | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`process did not exit within ${String(timeoutMs)}ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([child.status, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function checkWeb(
  ctx: RunContext,
  paths: Paths,
  running: { kill(signal?: string): void }[],
): Promise<void> {
  step("opensac web (HTTP + WebUI bundle + Core RPC)");
  const stateDir = join(paths.root, "web-state");
  const child = new runtime.Command(process.execPath, {
    args: [
      ctx.bin,
      "web",
      "--no-build",
      "--state-dir",
      stateDir,
      "--workdir",
      paths.workDir,
    ],
    cwd: paths.workDir,
    env: { OPENSAC_DIR: ctx.configDir, NO_COLOR: "1", CI: "1" },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(180_000),
  }).spawn();
  running.push(child);
  const lines = new LineReader(child.stdout as ReadableStream<Uint8Array>);
  const stderr = readAll(child.stderr);
  let url = "";
  const deadline = Date.now() + 120_000;
  while (url === "" && Date.now() < deadline) {
    const line = await lines.next(Math.max(1_000, deadline - Date.now()));
    const match = /^.*\bweb:\s+(http:\/\/\S+)\s*$/.exec(line);
    if (match !== null) url = match[1]!;
  }
  if (url === "") {
    child.kill("SIGKILL");
    await waitForExit(child, 5_000).catch(() => undefined);
    fail(`opensac web never reported its URL; stderr: ${decode(await stderr)}`);
  }

  // If the process died before it could serve, report that instead of a
  // confusing connection error from the first request.
  const early = await Promise.race([
    child.status.then((status) => status),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
  ]);
  if (early !== null) {
    fail(
      `opensac web exited before serving (code ${String(early.code)}, signal ${String(early.signal)}): ${decode(await stderr)}`,
    );
  }

  try {
    await checkWebSurface(url, stderr, child, running);
  } catch (error) {
    // Stop the server before waiting on stderr: that stream closes only when
    // the child exits.
    child.kill("SIGKILL");
    await waitForExit(child, 5_000).catch(() => undefined);
    fail(
      `${error instanceof Error ? error.message : String(error)}\nopensac web stderr: ${decode(await stderr)}`,
    );
  }
  ok(`served the WebUI and the Core protocol on ${url} and shut down cleanly`);
}

async function checkWebSurface(
  url: string,
  stderr: Promise<Uint8Array>,
  child: {
    kill(signal?: string): void;
    status: Promise<{ code: number; signal: string | null }>;
  },
  running: { kill(signal?: string): void }[],
): Promise<void> {
  const index = await fetchOk(new URL(url), "GET /");
  expect(
    (index.headers.get("content-type") ?? "").startsWith("text/html"),
    "GET / did not return HTML",
  );
  expect(
    (await index.text()).includes('id="root"'),
    "GET / did not serve the built WebUI entry document",
  );

  const health = await fetchOk(new URL("/health", url), "GET /health");
  expect(
    ((await health.json()) as { healthy?: boolean }).healthy === true,
    "GET /health did not report healthy",
  );

  const rpc = await fetch(new URL("/rpc", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core.health" }),
    signal: AbortSignal.timeout(10_000),
  });
  expect(rpc.ok, `POST /rpc returned HTTP ${String(rpc.status)}`);
  const rpcBody = (await rpc.json()) as {
    id?: number;
    result?: { healthy?: boolean; version?: string };
  };
  expect(rpcBody.id === 1, "POST /rpc did not echo the request id");
  expect(
    rpcBody.result?.healthy === true,
    `POST /rpc core.health failed: ${JSON.stringify(rpcBody)}`,
  );
  expect(
    rpcBody.result?.version === expectedVersion,
    `POST /rpc reported version ${String(rpcBody.result?.version)}`,
  );

  child.kill("SIGTERM");
  const status = await waitForExit(child, 30_000);
  running.pop();
  expect(
    status.code === 0,
    `opensac web exited ${String(status.code)} after SIGTERM; stderr: ${decode(await stderr)}`,
  );
}

async function checkAcp(
  bin: string,
  paths: Paths,
  running: { kill(signal?: string): void }[],
): Promise<void> {
  step("opensac acp --standalone (stdio JSON-RPC)");
  const child = new runtime.Command(process.execPath, {
    args: [bin, "acp", "--standalone"],
    cwd: paths.workDir,
    env: { OPENSAC_DIR: paths.acpConfig, NO_COLOR: "1", CI: "1" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(180_000),
  }).spawn();
  running.push(child);
  const lines = new LineReader(child.stdout as ReadableStream<Uint8Array>);
  const stderr = readAll(child.stderr);
  const writer = (child.stdin as WritableStream<Uint8Array>).getWriter();

  const initialized = await rpcRequest(
    writer,
    lines,
    1,
    "initialize",
    { protocolVersion: 1, clientCapabilities: {} },
    60_000,
  );
  expect(
    initialized["protocolVersion"] === 1,
    `initialize negotiated ${JSON.stringify(initialized["protocolVersion"])}`,
  );
  const capabilities = initialized["agentCapabilities"] as
    { loadSession?: boolean } | undefined;
  expect(
    capabilities?.loadSession === true,
    "initialize did not advertise session loading",
  );

  const created = await rpcRequest(
    writer,
    lines,
    2,
    "session/new",
    { cwd: paths.workDir, mcpServers: [] },
    120_000,
  );
  expect(
    typeof created["sessionId"] === "string" && created["sessionId"] !== "",
    "session/new did not return a persisted session id",
  );

  await writer.close();
  const status = await waitForExit(child, 60_000);
  running.pop();
  expect(
    status.code === 0,
    `opensac acp exited ${String(status.code)} after EOF; stderr: ${decode(await stderr)}`,
  );
  ok(`completed initialize + session/new (${String(created["sessionId"])})`);
}

/** The version embedded in `dist/node/package.json`. */
let expectedVersion = "";

async function main(): Promise<void> {
  console.log("OpenSAC installed-package smoke");
  expect(
    exists(join(distDir, "package.json")),
    "dist/node/package.json is missing. Run `npm run build:node` first.",
  );
  const manifest = JSON.parse(
    runtime.readTextFileSync(join(distDir, "package.json")),
  ) as { name: string; version: string };
  expectedVersion = manifest.version;
  // Catch a build that dropped the resources the installed CLI needs.
  expect(
    exists(join(distDir, "webui", "dist", "index.html")),
    "dist/node has no WebUI bundle. Build it with `npm run webui:storyboard` before `npm run build:node`.",
  );
  expect(
    exists(join(distDir, "sdk", "plugin", "mod.ts")),
    "dist/node does not ship the public plugin SDK.",
  );

  const tarball = findTarball(manifest.name, manifest.version);
  const paths = makePaths();
  const running: { kill(signal?: string): void }[] = [];
  let failure: unknown;
  try {
    await installTarball(tarball, paths);
    const bin = installedBin(paths.prefix, manifest.name);
    const ctx: RunContext = {
      bin,
      configDir: paths.config,
      workDir: paths.workDir,
    };
    await checkVersion(ctx, manifest.version);
    await checkDoctor(ctx, manifest.version);
    await checkBuiltinProjection(ctx);
    await checkPluginLifecycle(ctx, paths);
    await checkWeb(ctx, paths, running);
    await checkAcp(bin, paths, running);
    console.log("\ninstalled package smoke: PASS");
    cleanup(paths, true);
  } catch (error) {
    failure = error;
  } finally {
    for (const child of running) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  if (failure !== undefined) {
    const keep = runtime.env.get("OPENSAC_SMOKE_KEEP") === "1";
    cleanup(paths, !keep);
    const message =
      failure instanceof Error ? failure.message : String(failure);
    console.error(`\ninstalled package smoke: FAIL\n${message}`);
    if (keep) {
      console.error(`kept the smoke directory for inspection: ${paths.root}`);
    }
    runtime.exit(1);
  }
}

function cleanup(paths: Paths, remove: boolean): void {
  if (!remove) return;
  try {
    runtime.removeSync(paths.root, { recursive: true });
  } catch {
    // Leftover temp state must not turn a passing smoke into a failure.
  }
}

await main();
