// The WebUI's esbuild configuration, in one place.
//
// The build script (`build_webui_storyboard.ts`) and the WebUI tests both need
// the same options: the same loaders, the same splitting, and the two aliases
// that map the vendored tree's upstream dsh package specifiers onto the vendored
// copies of those packages. Duplicating the options is how a test ends up
// proving something the shipped build does not do, so they live here.
//
// Four options carry design weight:
//
//   - `tsconfigRaw`: the repository's `tsconfig.json` declares classic JSX
//     (`"jsx": "react"`) for the Ink TUI, and esbuild lets that file win over
//     the API's `jsx` setting for files under this repository. An empty raw
//     config makes the options below authoritative for the WebUI instead.
//   - `splitting`: the vendored highlighter loads one shiki grammar module per
//     language through a dynamic `import()`. Splitting keeps those as separate
//     chunks fetched on first use; without it esbuild inlines ~70 grammars
//     into the entry bundle.
//   - `alias`: `PathLabel` and `code-highlighting` import two upstream dsh util
//     packages. The vendoring script vendors those packages' sources into
//     `webui/vendored/utils/`, and the vendored files are byte-identical to
//     upstream — including their import specifiers — so the mapping from the
//     specifier to the vendored copy is declared here rather than by editing a
//     vendored file.
//   - React is bundled, not external: the WebUI is static assets served by the
//     Core over plain HTTP, and a bundle that imports bare `"react"` cannot
//     load in a browser. The server-render smoke test is the one exception —
//     it runs under Node, where `react` and `react-dom/server` must resolve to
//     the same copies the test process already loaded.

import type { BuildOptions } from "esbuild";
import { fromFileUrl, join } from "../src/compat/path.ts";

const REPO_ROOT = fromFileUrl(new URL("../", import.meta.url));

/**
 * The upstream dsh packages the vendored closure reaches through a bare
 * specifier, mapped to their vendored sources. Keep in sync with
 * `UTIL_PACKAGE_ROOTS` in `scripts/vendor_webui.ts`.
 */
export const VENDORED_UTIL_ALIASES: Readonly<Record<string, string>> = {
  "@deepseek-ai/dsh-util-workspace-path": join(
    REPO_ROOT,
    "webui",
    "vendored",
    "utils",
    "workspace-path",
    "index.ts",
  ),
  "@deepseek-ai/dsh-util-code-language": join(
    REPO_ROOT,
    "webui",
    "vendored",
    "utils",
    "code-language",
    "index.ts",
  ),
};

/** What a caller can vary about a WebUI build. */
export interface WebuiBuildOptions {
  /** Write the bundle to `outdir` (tests may build in memory). */
  write: boolean;
  /**
   * Keep React external so the bundle resolves it from `node_modules` at run
   * time. Only the Node server-render smoke test wants this: it must share one
   * React copy with the external `react-dom/server`.
   */
  externalReact?: boolean;
  /** esbuild's own chatter; the build script asks for `info`, tests for less. */
  logLevel?: "info" | "warning" | "error" | "silent";
}

/** The esbuild options every WebUI bundle is built with. */
export function webuiBuildOptions(
  entryPoints: string[],
  outdir: string,
  options: WebuiBuildOptions,
): BuildOptions {
  return {
    entryPoints,
    outdir,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["chrome120", "firefox120", "safari17"],
    jsx: "automatic",
    // The repository's tsconfig.json declares classic JSX for the TUI and
    // esbuild lets it win for files under this repository; an empty raw config
    // keeps the WebUI on the automatic runtime declared above.
    tsconfigRaw: "{}",
    loader: {
      ".tsx": "tsx",
      ".ts": "ts",
      ".css": "css",
      // The vendored screen sheets are CSS Modules; a sheet's running-whale
      // mask references a PNG beside it, inlined as a data URL so the bundle
      // stays self-contained (no loose asset to ship beside the JS).
      ".png": "dataurl",
      // KaTeX ships woff2 with woff/ttf fallbacks; all three are emitted beside
      // the bundle's CSS.
      ".woff2": "file",
      ".woff": "file",
      ".ttf": "file",
    },
    // The lazy shiki grammars must stay lazy: splitting keeps each dynamic
    // `import()` a separate chunk instead of inlining ~70 grammars.
    splitting: true,
    alias: { ...VENDORED_UTIL_ALIASES },
    external:
      options.externalReact === true
        ? [
            "react",
            "react-dom",
            "react-dom/client",
            "react/jsx-runtime",
            "react-dom/server",
          ]
        : ["react-dom/server"],
    define: { "process.env.NODE_ENV": '"development"' },
    // Tests build this bundle dozens of times per run; esbuild's per-file size
    // listing is noise there, so the default is quiet and the build script
    // opts into it.
    logLevel: options.logLevel ?? "warning",
    metafile: true,
    write: options.write,
  };
}
