// Tests for the vendored markdown chain (W2 follow-up).
//
// The conversation screen renders assistant text through the vendored
// `MarkdownText`, and its own tests fold events into rows rather than render
// DOM — so the renderer is proven here, by bundling `markdown_smoke.tsx` with
// the real WebUI build options and running it under Node:
//
//   1. every markdown block the renderer supports reaches real HTML elements
//      (headings, emphasis, lists, quotes, tables, fences, footnotes);
//   2. a fenced block renders as the vendored code card with its source
//      verbatim, and the highlighter behind it emits shiki's css-variables
//      tokens (proven directly, because server rendering never runs the
//      viewport effect that activates highlighting);
//   3. the streaming arm and the settled arm of the same document agree —
//      which is the property the conversation screen depends on, because a live
//      row streams and a replayed row is settled.
//
// Bundling (rather than importing the module directly) is what makes the CSS
// module imports, the KaTeX stylesheet, and the two vendored util aliases
// resolvable; running the bundle is what proves the chain works outside a
// browser.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { fromFileUrl, join } from "../../src/compat/path.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { build } from "esbuild";
import { test } from "#testing";
import { webuiBuildOptions } from "../../scripts/webui_build.ts";

const repoRoot = fromFileUrl(new URL("../../", import.meta.url));
const smokeEntry = join(repoRoot, "webui", "src", "markdown_smoke.tsx");
const outDir = join(repoRoot, "dist", "webui-smoke");

/** Empties the smoke bundle's output directory (esbuild leaves stale chunks). */
function cleanOutDir(): void {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
}

let smokeCache: Promise<{
  settled: string;
  streaming: string;
}> | null = null;

/** Bundles and runs the smoke entry once, returning its two rendered arms. */
function renderSmoke(): Promise<{
  settled: string;
  streaming: string;
}> {
  smokeCache ??= (async () => {
    // Inside the repository so the bundle's external `react`/`react-dom/server`
    // resolve from the workspace's node_modules; `dist/` is build output.
    //
    // One dependency is aliased for this Node run:
    // `decode-named-character-reference` ships a `browser` export that decodes
    // entities through `document`, which is the right variant for the shipped
    // bundle and has no Node equivalent. The test build pins the table-driven
    // variant instead; both decode the same references, and the shipped build
    // is untouched.
    cleanOutDir();
    await build({
      ...webuiBuildOptions([smokeEntry], outDir, {
        write: true,
        // Node resolves React for this run, so it must stay external and share
        // one copy with the external `react-dom/server`.
        externalReact: true,
      }),
      alias: {
        "decode-named-character-reference": join(
          repoRoot,
          "node_modules",
          "decode-named-character-reference",
          "index.js",
        ),
      },
    });
    const stdout = execFileSync(
      process.execPath,
      [join(outDir, "markdown_smoke.js")],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    const settled = stdout.split("---streaming---\n")[0] ?? "";
    const streaming = stdout.split("---streaming---\n")[1] ?? "";
    return {
      settled: settled.replace("---settled---\n", "").trim(),
      streaming: streaming.trim(),
    };
  })();
  return smokeCache;
}

/** Extracts the element names one arm renders, for the parity comparison. */
function elementNames(html: string): string[] {
  return [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)/g)].map(
    (match) => match[1],
  );
}

test("the vendored renderer turns markdown into real elements", async () => {
  const { settled } = await renderSmoke();
  assert(
    settled.includes("<h1"),
    `expected a heading: ${settled.slice(0, 200)}`,
  );
  assert(settled.includes("<strong>bold</strong>"), "expected bold text");
  assert(settled.includes("<em>emphasis</em>"), "expected emphasis");
  assert(settled.includes("<code>inline code</code>"), "expected inline code");
  assert(settled.includes("<blockquote>"), "expected a block quote");
  assert(settled.includes("<ul>"), "expected an unordered list");
  assert(settled.includes("<ol>"), "expected an ordered list");
  assert(settled.includes("<table>"), "expected a table");
  assert(settled.includes("<th"), "expected a table header");
  assert(settled.includes("<hr"), "expected a thematic break");
  assert(settled.includes('href="https://example.com"'), "expected a link");
  // Assistant-authored markdown is untrusted: raw HTML and unsafe protocols are
  // dropped by the renderer, and the footnote definition becomes a section.
  assert(settled.includes("footnote"), "expected a footnote section");
});

test("a fenced code block renders as a code card, not a text dump", async () => {
  const { settled } = await renderSmoke();
  // The fence becomes the vendored code card: a header naming the language, a
  // copy control, and the source verbatim inside a `pre`. Highlighting itself
  // activates on a viewport effect that server rendering never runs, so the
  // highlighter is proven directly below.
  assert(
    settled.includes("CodeBlock_card"),
    `expected the code card: ${settled.slice(0, 400)}`,
  );
  assert(
    settled.includes("<pre") &&
      settled.includes("<code>const answer: number = 42;</code>"),
    "expected the fenced source verbatim inside a pre",
  );
});

test("the vendored highlighter tokenizes code with shiki", async () => {
  // `highlight.ts` has no CSS-module import, so it can be exercised directly:
  // the settled fence swaps its plain arm for this HTML once activated.
  const { highlightToHtml } =
    await import("../vendored/primitives/markdown/highlight.ts");
  const html = highlightToHtml("const answer: number = 42;\n", "ts");
  assert(html !== undefined, "expected the typescript grammar to resolve");
  assert(
    (html ?? "").includes('class="shiki css-variables"'),
    `expected shiki's pre classes: ${(html ?? "").slice(0, 200)}`,
  );
  assert(
    (html ?? "").includes("var(--shiki-token-keyword)"),
    "expected the css-variables token colors",
  );
  assert((html ?? "").includes(">const<"), "expected a tokenized keyword");
  assert((html ?? "").includes("> 42<"), "expected a tokenized literal");
  // An unknown language stays plain rather than throwing: fence info strings are
  // assistant-authored.
  assertEquals(highlightToHtml("x\n", "not-a-language"), undefined);
});

test("the streaming arm and the settled arm render the same document", async () => {
  const { settled, streaming } = await renderSmoke();
  assertEquals(
    elementNames(streaming),
    elementNames(settled),
    "a streaming row must converge on the settled row's elements",
  );
});

test("the markdown chain needs nothing from the repository runtime", async () => {
  const result = await build({
    ...webuiBuildOptions([smokeEntry], outDir, { write: false }),
    metafile: true,
  });
  const inputs = Object.keys(result.metafile?.inputs ?? {});
  // esbuild reports module paths relative to the working directory; accept
  // either spelling so the check holds wherever the suite is invoked from.
  const runtimePrefixes = ["src/", `${join(repoRoot, "src")}/`];
  const runtimeInputs = inputs.filter((input) =>
    runtimePrefixes.some((prefix) => input.startsWith(prefix)),
  );
  assertEquals(
    runtimeInputs,
    [],
    `the renderer must stay a Core projection: ${runtimeInputs.join(", ")}`,
  );
  const vendored = inputs.filter((input) => input.includes("webui/vendored/"));
  assert(
    vendored.length > 20,
    `expected the vendored chain in the graph: ${vendored.length}`,
  );
  // The lazy grammars stay lazy: the entry must not inline them. `source.python`
  // only exists inside the python grammar, so its absence from the entry and
  // presence in another chunk is the splitting contract.
  const entry = result.outputFiles?.find((file) =>
    file.path.endsWith("markdown_smoke.js"),
  );
  assert(entry !== undefined, "the entry chunk must be built in memory");
  assertEquals(
    (entry.text ?? "").includes("source.python"),
    false,
    "a lazy grammar must not be inlined into the entry bundle",
  );
  const lazy = result.outputFiles?.some(
    (file) => file.path.endsWith(".js") && file.text.includes("source.python"),
  );
  assert(lazy, "the lazy grammars must still be emitted as their own chunks");
});
