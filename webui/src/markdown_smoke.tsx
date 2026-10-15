// Server-render smoke entry for the vendored markdown chain (W2 follow-up).
//
// The conversation screen renders assistant text through `MarkdownText`, and the
// screen's own tests are transport-free folds rather than DOM renders — so the
// renderer itself is proven here: this entry renders one document through
// `react-dom/server` and prints the HTML, and `markdown_render_test.ts` bundles
// it with the WebUI build options and runs it. That exercises the parser, the
// renderer, the shiki highlighter, and the two vendored util aliases together,
// with no browser involved.
//
// This file is a build entry for that test only; nothing in the app imports it.

import { renderToStaticMarkup } from "react-dom/server";

import { MarkdownText } from "../vendored/primitives/markdown/MarkdownText.tsx";

const LABELS = {
  code: {
    copyLabel: "Copy",
    copiedLabel: "Copied",
    toolbarLabels: {
      codeLabel: "Code",
      wrapLabel: "Wrap",
      unwrapLabel: "No wrap",
    },
  },
  footnotes: "Footnotes",
} as const;

/** One document covering every block the renderer supports. */
const DOCUMENT = `# Heading one

A paragraph with **bold**, *emphasis*, \`inline code\`, and a [link](https://example.com).

- list item one
- list item two

1. ordered first
2. ordered second

> a block quote

| column | value |
| --- | --- |
| a | 1 |

\`\`\`ts
const answer: number = 42;
\`\`\`

    indented code block

---

A footnote reference[^1].

[^1]: The footnote body.
`;

/** Renders the settled and the streaming arm of the same document. */
function main(): number {
  const settled = renderToStaticMarkup(
    <MarkdownText text={DOCUMENT} labels={LABELS} />,
  );
  const streaming = renderToStaticMarkup(
    <MarkdownText text={DOCUMENT} streaming labels={LABELS} />,
  );
  process.stdout.write(`---settled---\n${settled}\n`);
  process.stdout.write(`---streaming---\n${streaming}\n`);
  return 0;
}

process.exit(main());
