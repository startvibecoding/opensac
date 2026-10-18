// W1 vendoring and storyboard tests.
//
// Two claims are checked here:
//
//   1. the vendored tree is a byte-exact copy under the declared transform —
//      `scripts/vendor_webui.ts --check` re-derives it from upstream and
//      compares, so a hand edit or upstream drift fails the suite;
//   2. the storyboard renders that tree with no Core/Runtime dependency — the
//      bundle's module graph contains nothing from `src/`, and the emitted CSS
//      carries the `--osa-*` tokens and no upstream prefix.
//
// The build is ~30ms, so the storyboard is rebuilt here rather than trusting a
// checked-in artifact: `webui/dist/` is build output.

import { assertEquals, assert } from "../src/compat/assert.ts";
import { fromFileUrl, join } from "../src/compat/path.ts";
import { runtime as nodeRuntime } from "../src/platform/runtime.ts";
import { homeDir } from "../src/platform/platform.ts";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { test } from "#testing";
import {
  webuiBuildOptions,
  VENDORED_UTIL_ALIASES,
} from "../scripts/webui_build.ts";

const repoRoot = fromFileUrl(new URL("../", import.meta.url));
const storyboardDir = join(repoRoot, "webui", "storyboard");
const outDir = join(repoRoot, "webui", "dist");

/**
 * The upstream checkout the vendoring script re-derives from. The byte-exact
 * comparison is meaningful only where that checkout exists: it defaults to
 * `~/src/deepseek-harness` and honours `OSA_VENDOR_SOURCE` (CI or a pinned
 * checkout). Without it the case skips; the prefix/import checks below still
 * run on the vendored tree itself.
 */
function upstreamAvailable(): boolean {
  const override = process.env["OSA_VENDOR_SOURCE"];
  const root =
    override !== undefined && override.trim() !== ""
      ? override
      : join(homeDir(), "src", "deepseek-harness");
  try {
    return nodeRuntime.statSync(root).isDirectory;
  } catch {
    return false;
  }
}

interface BuildMeta {
  inputs: string[];
  outputs: string[];
}

/** Builds the storyboard and returns esbuild's module graph. */
async function buildStoryboard(): Promise<BuildMeta> {
  const result = await build(
    webuiBuildOptions([join(storyboardDir, "index.tsx")], outDir, {
      write: false,
    }),
  );
  return {
    inputs: Object.keys(result.metafile?.inputs ?? {}),
    outputs: Object.keys(result.metafile?.outputs ?? {}),
  };
}

test.skipIf(
  !upstreamAvailable(),
  "the vendored tree matches upstream under the declared transform",
  () => {
    // The vendor script is the only writer of webui/vendored; `--check`
    // re-derives and compares without touching the tree.
    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "vendor_webui.ts"), "--check"],
      { cwd: repoRoot, stdio: "pipe" },
    );
  },
);

test("the vendored tree carries no upstream token prefix", () => {
  const root = join(repoRoot, "webui", "vendored");
  const offenders: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of nodeRuntime.readDirSync(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        visit(path);
        continue;
      }
      if (!/\.(css|ts|tsx)$/.test(entry.name)) continue;
      const text = nodeRuntime.readTextFileSync(path);
      for (const prefix of ["--dsh-", "--dsw-", "data-dsh-"]) {
        if (text.includes(prefix)) offenders.push(`${path}: ${prefix}`);
      }
    }
  };
  visit(root);
  assertEquals(offenders, [], `upstream prefixes must not survive vendoring`);
});

test("the vendored tree only imports the reviewed web runtime", () => {
  // Static specifiers across the whole vendored tree (primitives, markdown, and
  // the two vendored util packages) must be exactly the reviewed set: the npm
  // modules the manifest records, plus the two upstream dsh packages whose
  // vendored copies the WebUI build aliases. The manifest is derived from
  // upstream by the vendor script, so a new dependency arriving upstream fails
  // here until it is reviewed.
  const root = join(repoRoot, "webui", "vendored");
  const external = new Set<string>();
  const visit = (dir: string): void => {
    for (const entry of nodeRuntime.readDirSync(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        visit(path);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name)) continue;
      const text = nodeRuntime.readTextFileSync(path);
      // Static and dynamic specifiers both count, mirroring the vendor
      // script's own closure scan (`specifiersOf`): named imports, side-effect
      // imports, and `import()` calls.
      const specifiers = [
        ...text.matchAll(/from\s+["']([^"']+)["']/g),
        ...text.matchAll(/import\s+["']([^"']+)["']/g),
        ...text.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g),
      ];
      for (const match of specifiers) {
        const specifier = match[1];
        if (specifier !== undefined && !specifier.startsWith(".")) {
          external.add(specifier);
        }
      }
    }
  };
  visit(root);
  const manifest = JSON.parse(
    nodeRuntime.readTextFileSync(join(root, "manifest.json")),
  ) as { externalModules: string[] };
  // Plus the two upstream dsh packages whose vendored copies the WebUI build
  // aliases: those specifiers stay in the vendored files by design.
  const reviewed = [
    ...manifest.externalModules,
    ...Object.keys(VENDORED_UTIL_ALIASES),
  ].sort();
  assertEquals(
    [...external].sort(),
    reviewed,
    "the vendored closure must stay inside the reviewed dependency set",
  );
});

test("the storyboard bundle contains no src/ module", async () => {
  const meta = await buildStoryboard();
  // Only the WebUI's own `webui/src` may appear; nothing from the repository's
  // runtime (`src/`) may reach the bundle. esbuild reports paths relative to
  // the working directory, so the check is anchored on the `src/` prefix
  // rather than a substring that `node_modules/*/src/*` also contains.
  const runtimeInputs = meta.inputs.filter((input) => input.startsWith("src/"));
  assertEquals(
    runtimeInputs,
    [],
    `the storyboard must render without Core/Runtime modules: ${runtimeInputs.join(", ")}`,
  );
  const vendored = meta.inputs.filter((input) =>
    input.includes("webui/vendored/"),
  );
  assert(
    vendored.length > 20,
    `expected the vendored tree in the graph: ${vendored.length}`,
  );
});

test("the app bundle is self-contained: no bare specifier imports", async () => {
  // The WebUI is static assets served over plain HTTP, so the shipped bundle
  // must not leave a bare `import "react"` behind for a browser to resolve.
  // React is bundled in; the one external module is `react-dom/server`, which
  // only the Node server-render smoke entry imports.
  const result = await build(
    webuiBuildOptions([join(repoRoot, "webui", "src", "index.tsx")], outDir, {
      write: false,
    }),
  );
  const entry = result.outputFiles?.find((file) =>
    file.path.endsWith("index.js"),
  );
  assert(entry !== undefined, "the app entry must be built in memory");
  // Import statements in esbuild's output start at column 0, so the scan is
  // anchored there — bundling React also bundles its dev-mode error strings,
  // which mention `from "react-dom"` mid-line and must not count.
  const bareImports = [
    ...(entry?.text ?? "").matchAll(/^import\b[^;]*?from\s+["']([^"']+)["']/gm),
    ...(entry?.text ?? "").matchAll(/^import\s+["']([^"']+)["']/gm),
  ]
    .map((match) => match[1])
    .filter((specifier) => !specifier?.startsWith("."));
  assertEquals(
    bareImports,
    [],
    `a browser cannot resolve bare specifiers: ${bareImports.join(", ")}`,
  );
  // And the runtime really is in there: the bundle's module graph contains the
  // workspace's React, so the entry is self-contained rather than empty.
  const inputs = Object.keys(result.metafile?.inputs ?? {});
  assert(
    inputs.some((input) => input.startsWith("node_modules/react/")),
    "expected React itself in the bundle",
  );
  assert(
    inputs.some((input) => input.startsWith("node_modules/react-dom/")),
    "expected react-dom in the bundle",
  );
});

test("the storyboard emits the renamed design tokens", async () => {
  const result = await build(
    webuiBuildOptions([join(storyboardDir, "index.tsx")], outDir, {
      write: false,
    }),
  );
  const css = result.outputFiles
    ?.filter((file) => file.path.endsWith(".css"))
    .map((file) => file.text)
    .join("\n");
  assert(css !== undefined && css.length > 0, "the storyboard must emit CSS");
  assert(css.includes("--osa-"), "the renamed tokens must reach the bundle");
  assert(css.includes("--osaw-"), "the composite tokens must reach the bundle");
  assertEquals(css.includes("--dsh-"), false, "no upstream prefix may ship");
  assertEquals(css.includes("--dsw-"), false, "no upstream prefix may ship");
});
