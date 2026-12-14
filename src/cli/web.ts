// The `opensac web` entry: the shared Core host plus the WebUI on one origin.
//
// It starts exactly the same Core Runtime Host as `opensac core` (same protocol,
// same auth, same discovery/lock lifecycle) and mounts the built WebUI bundle on
// the same HTTP listener, so a browser needs no CORS allowance and no dev
// proxy. An upgrade cannot carry the Authorization header, so an authenticated
// Core gives the page a one-time ticket for `/events` (proposal §12.3 finding 2,
// `src/core/ticket.ts`).
//
// The bundle is a build artifact: `npm run webui:storyboard` writes
// `webui/dist/`. Running from a source checkout without it builds it on demand;
// an installed CLI reports the missing bundle instead of serving an empty page.

import { execFileSync } from "node:child_process";
import { fromFileUrl, join, resolve } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { type CoreCommandOptions, startCoreCommand } from "./core.ts";
import { enterCoreHostEnvironment } from "../core/process_guard.ts";
import { current as currentVersion } from "../version/version.ts";
import { createStaticAssetHandler } from "../core/static_assets.ts";
import type { CoreStaticAssetHandler } from "../core/static_assets.ts";

/** Options for the `web` command. */
export interface WebCommandOptions {
  /** Cancels startup; normal shutdown uses the Core handle. */
  signal?: AbortSignal;
  /** Core state root, forwarded to the Core command. */
  stateDir?: string;
  /** Core configuration overrides, forwarded to the Core command. */
  config?: CoreCommandOptions["config"];
  /** WebUI bundle directory; defaults to `<repo>/webui/dist`. */
  distDir?: string;
  /**
   * Working directory new WebUI sessions use. Defaults to the process cwd, so
   * `opensac web` launched in a project opens that project rather than `/`.
   */
  workDir?: string;
  /** Skip the automatic bundle build when it is missing. */
  noBuild?: boolean;
  /** Injectable output for tests. */
  write?: (line: string) => void;
  /** Injectable Core starter for tests. */
  startCore?: typeof startCoreCommand;
}

/** The result of one `web` invocation. */
export interface WebCommandResult {
  exitCode: number;
  /** The URL the WebUI is served from. */
  url?: string;
  /** Set when the bundle could not be produced. */
  error?: string;
}

/**
 * The candidate bundle directories for one module location, in priority order.
 *
 * The bundle is a build artifact, so it lives in two places: a source checkout
 * keeps it at `<repo>/webui/dist`, and the published npm package copies it
 * beside the bundle as `<package>/webui/dist` (`scripts/build_node.ts`).
 * `import.meta.url` is this module in a checkout but `bin/opensac.js` in the
 * published artifact, so both layouts are candidates and the first one that
 * actually holds a built entry document wins.
 */
export function webDistCandidates(moduleUrl: URL): string[] {
  return [
    // Source checkout: this module is `<repo>/src/cli/web.ts`.
    join(fromFileUrl(new URL("../..", moduleUrl)), "webui", "dist"),
    // Published package: this module is inlined into `<package>/bin/opensac.js`.
    join(fromFileUrl(new URL("..", moduleUrl)), "webui", "dist"),
  ];
}

/** Resolves the WebUI bundle directory. */
export function resolveWebDistDir(explicit?: string): string {
  if (explicit !== undefined && explicit.trim() !== "") return explicit;
  const override = nodeRuntime.env.get("OSA_WEBUI_DIST");
  if (override !== undefined && override.trim() !== "") return override;
  const [source, packaged] = webDistCandidates(new URL(import.meta.url));
  if (webBundleExists(source)) return source;
  if (webBundleExists(packaged)) return packaged;
  // Neither layout holds a bundle yet. Report the checkout path: that is the
  // one whose build script can produce it.
  return source;
}

/** Reports whether the bundle directory holds a built entry document. */
export function webBundleExists(distDir: string): boolean {
  try {
    return nodeRuntime.statSync(join(distDir, "index.html")).isFile;
  } catch {
    return false;
  }
}

/** Reports whether the WebUI build script is present (a source checkout). */
function buildScriptExists(): boolean {
  try {
    return nodeRuntime.statSync(
      join(
        fromFileUrl(new URL("../..", import.meta.url)),
        "scripts",
        "build_webui_storyboard.ts",
      ),
    ).isFile;
  } catch {
    return false;
  }
}

/** Builds the WebUI bundle with the esbuild storyboard script. */
export function buildWebBundle(write: (line: string) => void): boolean {
  if (!buildScriptExists()) {
    // A published package ships the bundle, not the sources that build it.
    return false;
  }
  const script = join(
    fromFileUrl(new URL("../..", import.meta.url)),
    "scripts",
    "build_webui_storyboard.ts",
  );
  write("  building the WebUI bundle (npm run webui:storyboard)…");
  try {
    execFileSync(process.execPath, [script], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Stamps the launch working directory into the entry document.
 *
 * The page cannot infer it: a browser only knows its URL, and the Core's cwd is
 * a server-side fact. The placeholder meta is what the WebUI reads
 * (`webui/src/index.tsx`), so injecting it here keeps the browser a pure Core
 * projection: sessions created from the page belong to the directory the server
 * was launched in, not to `/`.
 */
export function injectWebWorkDir(html: string, workDir: string): string {
  const escaped = escapeAttribute(workDir);
  const meta = `<meta name="opensac-workdir" content="${escaped}" />`;
  const pattern = /<meta\s+name="opensac-workdir"[^>]*>/i;
  if (pattern.test(html)) return html.replace(pattern, meta);
  // A bundle predating the placeholder still gets the fact inserted.
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${meta}\n</head>`);
  }
  if (/<body[^>]*>/i.test(html)) {
    return html.replace(/<body[^>]*>/i, `${meta}\n$&`);
  }
  return `${meta}\n${html}`;
}

/** Escapes a value for one double-quoted HTML attribute. */
function escapeAttribute(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return " ";
      switch (character) {
        case "&":
          return "&amp;";
        case '"':
          return "&quot;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        default:
          return character;
      }
    })
    .join("");
}

/** The static handler `opensac web` mounts, with the cwd stamped into HTML. */
export function webStaticAssets(
  distDir: string,
  workDir: string,
): CoreStaticAssetHandler {
  return createStaticAssetHandler(distDir, {
    transformIndex: (html) => injectWebWorkDir(html, workDir),
  });
}

/** Runs `opensac web`: the Core host with the WebUI mounted on one origin. */
export async function executeWebCommand(
  options: WebCommandOptions = {},
): Promise<WebCommandResult> {
  const write = options.write ?? ((line: string) => console.log(line));
  const distDir = resolveWebDistDir(options.distDir);
  const workDir =
    options.workDir !== undefined && options.workDir.trim() !== ""
      ? resolve(nodeRuntime.cwd(), options.workDir)
      : nodeRuntime.cwd();
  if (!webBundleExists(distDir)) {
    if (options.noBuild === true) {
      return {
        exitCode: 1,
        error: `WebUI bundle not found in ${distDir}; run npm run webui:storyboard`,
      };
    }
    if (!buildWebBundle(write) || !webBundleExists(distDir)) {
      return {
        exitCode: 1,
        error: `WebUI bundle not found in ${distDir} and the build failed; run npm run webui:storyboard`,
      };
    }
  }
  const assets: CoreStaticAssetHandler = webStaticAssets(distDir, workDir);
  const start = options.startCore ?? startCoreCommand;
  // The entry owns the process signals, so a Ctrl+C stops the Core and releases
  // its registration and lock exactly like `opensac core` does.
  const controller = new AbortController();
  const external = options.signal;
  const relay = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) relay();
    else external.addEventListener("abort", relay, { once: true });
  }
  const signals = ["SIGINT", "SIGTERM"];
  for (const signal of signals) {
    try {
      process.on(signal, relay);
    } catch {
      // Restricted runtimes may not expose signal listeners.
    }
  }
  let handle: Awaited<ReturnType<typeof startCoreCommand>>;
  let stopOnAbort: (() => void) | undefined;
  try {
    const versionPin = nodeRuntime.env.get("OPENSAC_CORE_VERSION");
    const protocolPin = nodeRuntime.env.get("OPENSAC_CORE_PROTOCOL_VERSION");
    const version = versionPin ?? currentVersion();
    const protocolVersion =
      protocolPin === undefined ? undefined : Number(protocolPin);
    if (options.startCore === undefined) enterCoreHostEnvironment();
    handle = await start({
      version,
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options.config === undefined ? {} : { config: options.config }),
      staticAssets: assets,
      signal: controller.signal,
    });
    // A later abort (Ctrl+C, external cancellation) must run the same stop path
    // as `opensac core`. Aborting only the server would shut the listener down
    // but leave registration/lock cleanup unrun and `done` pending forever.
    stopOnAbort = () => {
      void handle.stop().catch(() => undefined);
    };
    if (controller.signal.aborted) stopOnAbort();
    else {
      controller.signal.addEventListener("abort", stopOnAbort, {
        once: true,
      });
    }
    write("  OpenSAC WebUI");
    write(`  bundle: ${distDir}`);
    write(`  workdir: ${workDir}`);
    write(`  web:    ${handle.url}`);
    const base = handle.url.endsWith("/") ? handle.url : `${handle.url}/`;
    write(`  rpc:    ${base}rpc`);
    write(`  events: ${base.replace(/^http/, "ws")}events`);
    write("");
    write("  Open the web URL in a browser. Ctrl+C stops the Core.");
    const exitCode = await handle.done;
    return { exitCode, url: handle.url };
  } finally {
    // The relay must live for the whole serving lifetime, not just startup:
    // removing it after `start` resolves would leave the server with no way to
    // stop the Core on Ctrl+C and release its registration and lock.
    if (stopOnAbort !== undefined) {
      controller.signal.removeEventListener("abort", stopOnAbort);
    }
    for (const signal of signals) {
      try {
        process.off(signal, relay);
      } catch {
        // ignore
      }
    }
    if (external !== undefined) external.removeEventListener("abort", relay);
  }
}
