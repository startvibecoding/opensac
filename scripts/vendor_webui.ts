// Vendors the deepseek-harness (dsh) presentation layer into this repository
// (W1 of the WebUI track).
//
// The rule this script enforces is the one that makes vendoring safe: **one
// declared text transform, nothing else**. Every file is copied with the token
// prefixes renamed (`--dsh-*` → `--osa-*`, `--dsw-*` → `--osaw-*`,
// `data-dsh-*` → `data-osa-*`) and then asserted to round-trip — restoring the
// prefixes must reproduce the upstream bytes exactly. Any edit that is not the
// declared transform fails the build, so the vendored tree can never silently
// drift into a fork.
//
// Usage:
//   node scripts/vendor_webui.ts            # (re)generate webui/vendored
//   node scripts/vendor_webui.ts --check    # verify only (used by tests)
//
// The upstream source root defaults to `~/src/deepseek-harness` and can be
// pointed elsewhere with `OSA_VENDOR_SOURCE` (CI, or a pinned checkout).
//
// Scope: the framework-free primitive atoms, the design-token sheets, and the
// W2 markdown chain (markdown renderer, code/diff cards, file-type icons, path
// label). The two upstream dsh packages the chain reaches through bare
// specifiers (`@deepseek-ai/dsh-util-workspace-path`,
// `@deepseek-ai/dsh-util-code-language`) are vendored from their own upstream
// roots into `webui/vendored/utils/`, and the WebUI build aliases those
// specifiers onto them — so the vendored files stay byte-identical to upstream
// while importing nothing this repository has not vendored. See
// `webui/vendored/README.md`.

import { createHash } from "node:crypto";
import { homeDir } from "../src/platform/platform.ts";
import { runtime as nodeRuntime } from "../src/platform/runtime.ts";
import { join } from "../src/compat/path.ts";

/** One declared transform rule: upstream prefix → vendored prefix. */
type TransformRule = readonly [from: string, to: string];

/** The declared transform: upstream prefix → vendored prefix. */
const TRANSFORMS: readonly TransformRule[] = [
  ["--dsh-", "--osa-"],
  ["--dsw-", "--osaw-"],
  ["data-dsh-", "data-osa-"],
];

/** Reverses {@link TRANSFORMS}, for the byte-level round-trip assertion. */
const RESTORE: ReadonlyArray<readonly [string, string]> = TRANSFORMS.map(
  ([from, to]) => [to, from],
);

/** Text file extensions the transform applies to. */
const TEXT_EXTENSIONS = new Set([".css", ".ts", ".tsx", ".json", ".md"]);

/**
 * The seed files (relative to the upstream `ui-primitives/src` directory). The
 * closure over their relative imports is what actually gets vendored, so a seed
 * cannot silently pull in a file that needs an unvendored package.
 */
const PRIMITIVE_SEEDS: readonly string[] = [
  "Button.tsx",
  "Input.tsx",
  "Modal.tsx",
  "Checkbox.tsx",
  "Switch.tsx",
  "SegmentedControl.tsx",
  "SegmentedTabs.tsx",
  "Pill.tsx",
  "Tag.tsx",
  "StateDot.tsx",
  "DisclosureRow.tsx",
  "TextShimmer.tsx",
  "Menu.tsx",
  "MenuSurface.tsx",
  "MenuGroup.tsx",
  "InlineEditor.tsx",
  "FoldToggle.tsx",
  "ConnectionIndicator.tsx",
  "ConfigField.tsx",
  "CommandText.tsx",
  "HoverCard.tsx",
  "ImagePreview.tsx",
  "ImageLightbox.tsx",
  "BrandWordmark.tsx",
  "FishLogo.tsx",
  // The W2 conversation screen's renderers: assistant markdown, diff/code
  // cards, and the file/path glyphs the tool rows show. Their relative-import
  // closure pulls the parser, the incremental streaming renderer, the shiki
  // highlighter, and the icon artwork.
  "markdown/MarkdownText.tsx",
  "DiffBlock.tsx",
  "FileTypeIcon.tsx",
  "PathLabel.tsx",
];

/**
 * Upstream dsh packages the vendored closure may reach through a bare
 * specifier, mapped to their upstream source root (relative to the upstream
 * checkout). Their `index` files are vendored into `utils/<name>/` and the
 * WebUI build aliases the specifier there, which is what keeps the importing
 * file byte-identical to upstream.
 */
const UTIL_PACKAGE_ROOTS: Readonly<Record<string, string>> = {
  "@deepseek-ai/dsh-util-workspace-path": "packages/util/workspace-path/src",
  "@deepseek-ai/dsh-util-code-language": "packages/util/code-language/src",
};

/** The vendored subtree one upstream package lands in. */
function utilPrefix(specifier: string): string {
  return `utils/${specifier.replace("@deepseek-ai/dsh-util-", "")}`;
}

/**
 * Bare module specifiers the vendored closure may import, besides the dsh
 * packages in {@link UTIL_PACKAGE_ROOTS}. Anything else is a hard failure: it
 * means the closure reached a module this repository has neither vendored nor
 * declared a dependency for.
 */
const ALLOWED_EXTERNAL_MODULES: readonly string[] = [
  "react",
  "react-dom",
  "clsx",
  // The markdown chain's third-party renderers (root-package devDependencies,
  // bundled into the WebUI build only).
  "katex",
  "katex/dist/katex.min.css",
  "diff",
  "anser",
  // CC0-1.0 artwork set (site marks for well-known link hosts); the npm
  // package is MIT, the icon paths are CC0 — noted in the vendored README.
  "simple-icons",
  // Type-only (`import type * as Md from 'mdast'`): erased at build time, so
  // the workspace declares `@types/mdast` rather than the `mdast` stub.
  "mdast",
  "mdast-util-from-markdown",
  "mdast-util-gfm",
  "mdast-util-math",
  "micromark-extension-gfm",
  "micromark-extension-math",
  "micromark-factory-space",
  "micromark-util-character",
  "micromark-util-classify-character",
  "micromark-core-commonmark",
  "micromark-util-sanitize-uri",
  "micromark-util-symbol",
  "micromark-util-types",
  "shiki/core",
  "shiki/engine/javascript",
];

/**
 * Module-specifier prefixes the closure may import dynamically. The shiki
 * grammar table loads one `@shikijs/langs/<language>` module per language on
 * first use, so the closure names the prefix rather than every grammar.
 */
const ALLOWED_DYNAMIC_PREFIXES: readonly string[] = ["@shikijs/langs/"];

/** The design-token sheets vendored from `ui-theme/src/styles`. */
const THEME_FILES: readonly string[] = [
  "base.css",
  "corner-shape.css",
  "design-platform.css",
  "focus.css",
  "gradient-shadow-text.css",
  "scrollbar.css",
  "shiki.css",
];

const PRIMITIVES_ROOT = "packages/client/ui-primitives/src";
const THEME_ROOT = "packages/client/ui-theme/src/styles";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const VENDOR_ROOT = join(REPO_ROOT, "webui", "vendored");
const MANIFEST_PATH = join(VENDOR_ROOT, "manifest.json");

interface ManifestEntry {
  /** Repo-relative path under `webui/vendored`. */
  path: string;
  /** Upstream-relative source path. */
  source: string;
  /** SHA-256 of the upstream bytes (drift detection). */
  sha256: string;
  bytes: number;
}

interface VendorManifest {
  generator: string;
  source: string;
  transforms: Array<{ from: string; to: string }>;
  /** The bare specifiers the closure imports outside the vendored tree. */
  externalModules: string[];
  files: ManifestEntry[];
}

function upstreamRoot(): string {
  const override = nodeRuntime.env.get("OSA_VENDOR_SOURCE");
  if (override !== undefined && override.trim() !== "") return override;
  return join(homeDir(), "src", "deepseek-harness");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function applyTransforms(
  text: string,
  rules: readonly TransformRule[],
): string {
  let out = text;
  for (const [from, to] of rules) out = out.split(from).join(to);
  return out;
}

function isTextFile(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?from\s+)?["']([^"']+)["']/g;
const BARE_IMPORT = /import\s+["']([^"']+)["']/g;
/** Dynamic `import("…")`, e.g. the shiki grammar table's lazy languages. */
const DYNAMIC_IMPORT = /import\s*\(\s*["']([^"']+)["']\s*\)/g;

/** One queued file, the vendored subtree it lands in, and its upstream root. */
interface QueueEntry {
  /** Absolute upstream path. */
  file: string;
  /** Vendored subtree prefix, e.g. `primitives` or `utils/code-language`. */
  prefix: string;
  /** Absolute upstream root the file's relative path is measured from. */
  root: string;
}

/** The closure result: files with their vendored targets, plus external modules. */
interface Closure {
  files: Array<{ file: string; target: string; root: string }>;
  external: string[];
}

/** Extracts every module specifier one file references, static or dynamic. */
function specifiersOf(src: string): Set<string> {
  const specifiers = new Set<string>();
  for (const match of src.matchAll(IMPORT_SPECIFIER)) {
    specifiers.add(match[1]);
  }
  for (const match of src.matchAll(BARE_IMPORT)) {
    specifiers.add(match[1]);
  }
  for (const match of src.matchAll(DYNAMIC_IMPORT)) {
    specifiers.add(match[1]);
  }
  return specifiers;
}

/** Resolves one relative specifier to a source file, or undefined. */
function resolveRelative(spec: string, fromFile: string): string | undefined {
  const base = join(join(fromFile, ".."), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.css`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    try {
      if (nodeRuntime.statSync(candidate).isFile) return candidate;
    } catch {
      // not this candidate
    }
  }
  return undefined;
}

/** Resolves one upstream dsh package specifier to its `index` entry. */
function resolveUtilPackage(
  sourceRoot: string,
  specifier: string,
): QueueEntry | undefined {
  const root = UTIL_PACKAGE_ROOTS[specifier];
  if (root === undefined) return undefined;
  const absoluteRoot = join(sourceRoot, root);
  for (const name of ["index.ts", "index.tsx"]) {
    const file = join(absoluteRoot, name);
    try {
      if (nodeRuntime.statSync(file).isFile) {
        return { file, prefix: utilPrefix(specifier), root: absoluteRoot };
      }
    } catch {
      // not this candidate
    }
  }
  return undefined;
}

/**
 * Computes the closure of the seeds over their relative imports, following the
 * two vendored dsh packages through their bare specifiers.
 *
 * A seed cannot silently pull in a file that needs an unvendored package: an
 * unknown bare specifier, an unresolvable relative import, or a dynamic import
 * outside the allowed prefixes is a hard failure.
 */
function vendoredClosure(sourceRoot: string): Closure {
  const primitivesRoot = join(sourceRoot, PRIMITIVES_ROOT);
  const queue: QueueEntry[] = PRIMITIVE_SEEDS.map((seed) => ({
    file: join(primitivesRoot, seed),
    prefix: "primitives",
    root: primitivesRoot,
  }));
  const seen = new Map<string, QueueEntry>();
  const external = new Set<string>();
  while (queue.length > 0) {
    const entry = queue.shift();
    if (entry === undefined || seen.has(entry.file)) continue;
    if (!nodeRuntime.statSync(entry.file).isFile) {
      throw new Error(`vendoring seed is missing upstream: ${entry.file}`);
    }
    seen.set(entry.file, entry);
    const src = nodeRuntime.readTextFileSync(entry.file);
    for (const specifier of specifiersOf(src)) {
      if (specifier.startsWith(".")) {
        const resolved = resolveRelative(specifier, entry.file);
        if (resolved === undefined) {
          throw new Error(
            `unresolved relative import ${specifier} in ${entry.file}; the vendoring whitelist must name it`,
          );
        }
        queue.push({ file: resolved, prefix: entry.prefix, root: entry.root });
        continue;
      }
      const util = resolveUtilPackage(sourceRoot, specifier);
      if (util !== undefined) {
        queue.push(util);
        continue;
      }
      external.add(specifier);
    }
  }
  const disallowed = [...external]
    .filter((specifier) => !ALLOWED_EXTERNAL_MODULES.includes(specifier))
    .filter(
      (specifier) =>
        !ALLOWED_DYNAMIC_PREFIXES.some((prefix) =>
          specifier.startsWith(prefix),
        ),
    )
    .sort();
  if (disallowed.length > 0) {
    throw new Error(
      `the vendoring closure imports modules this repository has not vendored: ${disallowed.join(", ")}`,
    );
  }
  const files = [...seen.values()].map((entry) => ({
    file: entry.file,
    target: join(entry.prefix, entry.file.slice(entry.root.length + 1)),
    root: entry.root,
  }));
  return { files, external: [...external].sort() };
}

/** One file's vendoring result. */
interface VendoredFile {
  target: string;
  source: string;
  /** The upstream source root the file was vendored from (for the README). */
  root: string;
  text: string;
  sha256: string;
}

function vendorFile(
  sourceRoot: string,
  sourcePath: string,
  targetPath: string,
  vendoringRoot: string,
): VendoredFile {
  const text = nodeRuntime.readTextFileSync(sourcePath);
  const transformed = isTextFile(sourcePath)
    ? applyTransforms(text, TRANSFORMS)
    : text;
  if (isTextFile(sourcePath)) {
    // The declared transform must be the *only* change: restoring the prefixes
    // has to reproduce the upstream bytes exactly.
    const restored = applyTransforms(transformed, RESTORE);
    if (restored !== text) {
      throw new Error(
        `vendoring round-trip failed for ${sourcePath}: the transform is not reversible for this file`,
      );
    }
    for (const [from] of TRANSFORMS) {
      if (transformed.includes(from)) {
        throw new Error(
          `vendored ${targetPath} still contains the upstream prefix ${from}`,
        );
      }
    }
  }
  return {
    target: targetPath,
    source: sourcePath.slice(sourceRoot.length + 1),
    root: vendoringRoot.slice(sourceRoot.length + 1),
    text: transformed,
    sha256: sha256(text),
  };
}

function collect(sourceRoot: string): {
  vendored: VendoredFile[];
  external: string[];
} {
  const closure = vendoredClosure(sourceRoot);
  const vendored = closure.files.map(({ file, target, root }) =>
    vendorFile(sourceRoot, file, target, root),
  );
  for (const name of THEME_FILES) {
    const file = join(sourceRoot, THEME_ROOT, name);
    if (!nodeRuntime.statSync(file).isFile) {
      throw new Error(`theme sheet is missing upstream: ${file}`);
    }
    vendored.push(
      vendorFile(
        sourceRoot,
        file,
        join("theme", name),
        join(sourceRoot, THEME_ROOT),
      ),
    );
  }
  return {
    vendored: vendored.sort((a, b) => a.target.localeCompare(b.target)),
    external: closure.external,
  };
}

function write(
  vendored: VendoredFile[],
  sourceRoot: string,
  external: string[],
): void {
  nodeRuntime.removeSync(VENDOR_ROOT, { recursive: true });
  nodeRuntime.mkdirSync(VENDOR_ROOT, { recursive: true });
  for (const file of vendored) {
    const target = join(VENDOR_ROOT, file.target);
    nodeRuntime.mkdirSync(join(target, ".."), { recursive: true });
    nodeRuntime.writeTextFileSync(target, file.text);
  }
  const manifest: VendorManifest = {
    generator: "scripts/vendor_webui.ts",
    source: sourceRoot,
    transforms: TRANSFORMS.map(([from, to]) => ({ from, to })),
    externalModules: external,
    files: vendored.map((file) => ({
      path: `webui/vendored/${file.target}`,
      source: file.source,
      sha256: file.sha256,
      bytes: file.text.length,
    })),
  };
  nodeRuntime.writeTextFileSync(
    MANIFEST_PATH,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(VENDOR_ROOT, "README.md"),
    readme(vendored, external),
  );
}

/**
 * The vendored tree's README, generated together with the tree.
 *
 * It used to be hand-written inside a directory whose own rule is "do not
 * hand-edit anything here", so one `npm run vendor:webui` run deleted it.
 * Generating it keeps that rule true and keeps the documentation in sync with
 * what the closure actually reached.
 */
function readme(vendored: VendoredFile[], external: string[]): string {
  const byPrefix = new Map<string, { sources: Set<string>; files: number }>();
  for (const file of vendored) {
    const prefix = file.target.split("/")[0] ?? "";
    const upstreamRoot = file.root;
    const current = byPrefix.get(prefix);
    if (current === undefined) {
      byPrefix.set(prefix, { sources: new Set([upstreamRoot]), files: 1 });
      continue;
    }
    current.sources.add(upstreamRoot);
    current.files += 1;
  }
  const rows = [...byPrefix]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([prefix, { sources, files }]) => {
      const what =
        prefix === "primitives"
          ? "Framework-free React atoms: controls, indicators, disclosure, menu, modal, media, brand marks, the markdown renderer, the diff/code cards, and the file/path glyphs"
          : prefix === "theme"
            ? "The design-token sheets the atoms are styled from"
            : prefix === "utils"
              ? "Browser-safe path and language helpers, vendored from the two upstream dsh packages the closure imports"
              : "generated by the vendoring script";
      const source = [...sources]
        .sort()
        .map((entry) => `\`${entry}\``)
        .join(", ");
      return `| \`${prefix}/\` | ${source} | ${what} (${files} files) |`;
    })
    .join("\n");
  const modules = external
    .filter((name) => !name.startsWith("@shikijs/langs/"))
    .map((name) => `\`${name}\``)
    .join(", ");
  return `# webui/vendored

Vendored presentation layer from [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
(dsh), ported for the OpenSAC WebUI track (W1 of
\`docs/proposal/everything-is-a-plugin-proposal.md\` §12, extended with the W2
markdown chain).

**Do not hand-edit anything in this directory — including this README.** Every
file is generated by \`scripts/vendor_webui.ts\` (\`npm run vendor:webui\`) and
verified by \`npm run vendor:webui:check\`. The generator applies exactly one
declared text transform and then asserts that restoring the prefixes reproduces
the upstream bytes, so any edit that is not that transform fails the check. This
is what keeps the vendored tree a *copy* rather than a fork.

## Contents

| Path | Upstream source | What it is |
|---|---|---|
${rows}

## Source

deepseek-harness, MIT licensed. The full license text and copyright notice live
in \`LICENSES/deepseek-harness/MIT.txt\` and must travel with any copy of this
directory.

The generator reads a local checkout of deepseek-harness. It defaults to
\`~/src/deepseek-harness\` and honours \`OSA_VENDOR_SOURCE\` so CI (or a pinned
checkout) can point elsewhere. The manifest (\`manifest.json\`) records the
upstream path and SHA-256 of every file plus the external modules the closure
reached, so drift is detectable without the upstream tree present.

## Transform

| Upstream | Vendored |
|---|---|
| \`--dsh-*\` | \`--osa-*\` |
| \`--dsw-*\` | \`--osaw-*\` |
| \`data-dsh-*\` | \`data-osa-*\` |

Only these three prefixes change; file contents, logic, and structure are
byte-identical otherwise (asserted per file). Upstream's third prefix family
(\`--ds-*\`, base variables defined in \`theme/base.css\`) is intentionally left
untouched: it is internal to the token sheets, and renaming it would widen the
transform without a consumer needing it.

## External modules

The closure imports these npm modules besides React: ${modules}, plus the lazy
shiki grammars \`@shikijs/langs/<language>\` (one dynamic \`import()\` per
language). They are devDependencies of the workspace: only the built
\`webui/dist\` ships, and it bundles React in — a browser cannot resolve a bare
\`"react"\` import, so the dist is self-contained. The generator's
\`ALLOWED_EXTERNAL_MODULES\` (and the \`@shikijs/langs/\` dynamic-import prefix)
is the reviewed set; a module arriving upstream that is not on it fails the
vendoring run until it is reviewed.

Two upstream dsh packages are reached through bare specifiers
(\`@deepseek-ai/dsh-util-workspace-path\`, \`@deepseek-ai/dsh-util-code-language\`).
Their sources are vendored into \`utils/\`, and \`scripts/webui_build.ts\`
aliases those specifiers onto the vendored copies — which is what lets the
importing files stay byte-identical to upstream.

Licenses: the vendored dsh code is MIT (\`LICENSES/deepseek-harness/MIT.txt\`).
Of the npm modules above, \`simple-icons\` is MIT as a package but its icon
artwork is CC0-1.0, and \`diff\` is BSD-3-Clause; both travel with their own
notices inside the installed packages.

## Use

The WebUI is a Core projection: it imports the vendored presentation layer and
renders \`CoreRuntimeEvent\`s, and imports **nothing** from \`src/\`. The
storyboard (\`webui/storyboard/\`, built by \`npm run webui:storyboard\`)
renders every vendored primitive with no Core dependency at all, which is the
proof that this tree is self-contained. \`src/architecture\` rejects any
\`webui/\` import of \`src/\`.

## Update procedure

1. Update the local deepseek-harness checkout (or point \`OSA_VENDOR_SOURCE\` at
   the revision you want).
2. \`npm run vendor:webui\` and review the diff: it must be limited to the
   transform, plus files added/removed by upstream.
3. \`npm run vendor:webui:check\` and \`npm test\` must pass.
4. Record the upstream revision in the commit message. Upstream drift is never
   tracked automatically: re-vendoring is always an explicit, reviewed diff.
`;
}

/** Re-derives the vendored tree from upstream and compares it byte-for-byte. */
function check(sourceRoot: string): string[] {
  const problems: string[] = [];
  let manifest: VendorManifest;
  try {
    manifest = JSON.parse(
      nodeRuntime.readTextFileSync(MANIFEST_PATH),
    ) as VendorManifest;
  } catch {
    return [`${MANIFEST_PATH} is missing or unreadable; run the vendor script`];
  }
  const expected = collect(sourceRoot);
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const recordedExternal = manifest.externalModules ?? [];
  if (
    recordedExternal.length !== expected.external.length ||
    recordedExternal.some((name, index) => name !== expected.external[index])
  ) {
    problems.push(
      `the closure's external modules changed (${expected.external.join(", ")}); re-run the vendor script and review the allowlist`,
    );
  }
  for (const file of expected.vendored) {
    const repoPath = `webui/vendored/${file.target}`;
    const entry = byPath.get(repoPath);
    if (entry === undefined) {
      problems.push(
        `${repoPath} is vendored upstream but missing from the manifest`,
      );
      continue;
    }
    byPath.delete(repoPath);
    if (entry.sha256 !== file.sha256) {
      problems.push(
        `${repoPath} no longer matches upstream (${entry.source}); re-run the vendor script`,
      );
      continue;
    }
    let onDisk: string;
    try {
      onDisk = nodeRuntime.readTextFileSync(join(REPO_ROOT, repoPath));
    } catch {
      problems.push(`${repoPath} is in the manifest but missing on disk`);
      continue;
    }
    if (onDisk !== file.text) {
      problems.push(
        `${repoPath} differs from the declared transform; hand edits are not allowed`,
      );
    }
  }
  for (const leftover of byPath.keys()) {
    problems.push(
      `${leftover} is in the manifest but no longer vendored upstream`,
    );
  }
  // The README is generated with the tree, so it must match too — a stale one
  // documents a tree that no longer exists.
  const expectedReadme = readme(expected.vendored, expected.external);
  let onDiskReadme: string | undefined;
  try {
    onDiskReadme = nodeRuntime.readTextFileSync(join(VENDOR_ROOT, "README.md"));
  } catch {
    onDiskReadme = undefined;
  }
  if (onDiskReadme !== expectedReadme) {
    problems.push(
      "webui/vendored/README.md is stale; re-run the vendor script to regenerate it",
    );
  }
  return problems;
}

function main(): number {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--check");
  const sourceRoot = upstreamRoot();
  if (!nodeRuntime.statSync(sourceRoot).isDirectory) {
    console.error(
      `upstream source not found: ${sourceRoot} (set OSA_VENDOR_SOURCE)`,
    );
    return 2;
  }
  if (verifyOnly) {
    const problems = check(sourceRoot);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`- ${problem}`);
      return 1;
    }
    console.log(`vendored tree matches upstream (${sourceRoot})`);
    return 0;
  }
  const vendored = collect(sourceRoot);
  write(vendored.vendored, sourceRoot, vendored.external);
  console.log(
    `vendored ${vendored.vendored.length} files into webui/vendored (source: ${sourceRoot})`,
  );
  return 0;
}

process.exit(main());
