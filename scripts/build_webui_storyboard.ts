// Builds the WebUI: the conversation screen by default, the vendored
// primitives storyboard on `#/storyboard`, bundled into `webui/dist/` with
// esbuild.
//
// The app entry mounts both screens (`webui/src/index.tsx`), and the storyboard
// half proves the vendored tree renders with no Core, Runtime, or `src/`
// dependency. The bundle is self-contained: React is bundled in, because a
// browser cannot resolve a bare `"react"` import, and the lazy shiki grammars
// stay separate chunks that load on first use.
//
// Usage: `npm run webui:storyboard` (writes webui/dist/, which is build output
// and must not be hand-edited).

import { build } from "esbuild";
import { runtime as nodeRuntime } from "../src/platform/runtime.ts";
import { join } from "../src/compat/path.ts";
import { webuiBuildOptions } from "./webui_build.ts";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const OUT_DIR = join(REPO_ROOT, "webui", "dist");

async function main(): Promise<number> {
  // The bundle's assets are content-hashed, so a rebuild leaves the previous
  // run's chunks behind. esbuild does not clean its outdir, and stale chunks
  // would ship in the npm package (and could even be served) — so the output
  // directory is emptied first.
  await nodeRuntime.remove(OUT_DIR, { recursive: true }).catch(() => {});
  await nodeRuntime.mkdir(OUT_DIR, { recursive: true });
  const result = await build(
    webuiBuildOptions([join(REPO_ROOT, "webui", "src", "index.tsx")], OUT_DIR, {
      write: true,
      logLevel: "info",
    }),
  );
  nodeRuntime.writeTextFileSync(
    join(OUT_DIR, "meta.json"),
    JSON.stringify(
      {
        inputs: Object.keys(result.metafile?.inputs ?? {}),
        outputs: Object.keys(result.metafile?.outputs ?? {}),
      },
      null,
      2,
    ),
  );
  nodeRuntime.copyFileSync(
    join(REPO_ROOT, "webui", "src", "index.html"),
    join(OUT_DIR, "index.html"),
  );
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
