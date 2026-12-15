// Port of github.com/startvibecoding/GoStreamingMarkdown, covering the parser,
// renderer, and gsm/gsm_test.go. Outputs are byte-identical to the Go library
// across a differential corpus (well-formed Markdown, tables, `<br>`, LaTeX,
// Unicode, streaming partials, narrow widths), except for the deliberate
// improvements documented below: this port keeps inline style open across
// wrapped lines and normalizes escapes by code point rather than byte.

import { assert, assertEquals } from "../compat/assert.ts";
import stringWidth from "string-width";
import {
  computeIDs,
  createStream,
  defaultOption,
  defaultTheme,
  gsmRender,
  lightTheme,
  Node,
  NodeType,
  parse,
  Renderer,
  streamOption,
  stripANSI,
  visualWidth,
  wrapANSI,
} from "./mod.ts";
import { test } from "#testing";

function root(src: string): Node {
  return parse(src, defaultOption());
}

// ── Parser: blocks ──────────────────────────────────────────────────────────

test("heading levels and trailing hashes", () => {
  const doc = root("## Heading ##");
  const h = doc.findChild(NodeType.Heading)!;
  assertEquals(h.level, 2);
  assertEquals(h.children[0].text, "Heading");
});

test("heading requires a space", () => {
  const doc = root("#nos");
  assertEquals(doc.findChild(NodeType.Heading), undefined);
  assertEquals(doc.findChild(NodeType.Paragraph)!.textContent(), "#nos\n");
});

test("paragraph and hard break", () => {
  const doc = root("line1  \nline2");
  const p = doc.findChild(NodeType.Paragraph)!;
  assertEquals(
    p.children.some((c) => c.type === NodeType.HardBreak),
    true,
  );
  assertEquals(p.textContent(), "line1\nline2\n");
});

test("fenced code block", () => {
  const doc = root("```go\nx := 1\n```");
  const code = doc.findChild(NodeType.FencedCodeBlock)!;
  assertEquals(code.language, "go");
  assertEquals(code.code, "x := 1");
});

test("indented code block", () => {
  const doc = root("    code line");
  const code = doc.findChild(NodeType.IndentedCodeBlock)!;
  assertEquals(code.code, "code line");
});

test("blockquote nested", () => {
  const doc = root("> outer\n>\n> > inner");
  const bq = doc.findChild(NodeType.Blockquote)!;
  assertEquals(bq.quoteLevel, 0);
  assertEquals(
    stripANSI(gsmRender("> outer\n>\n> > inner", 30)),
    "│ outer\n│ \n│ │ inner\n\n",
  );
});

test("unordered list with task items", () => {
  const doc = root("- a\n- [x] b\n- [ ] c");
  const list = doc.findChild(NodeType.UnorderedList)!;
  assertEquals(list.children.length, 3);
  assertEquals(list.children[1].isTaskItem, true);
  assertEquals(list.children[1].checked, true);
  assertEquals(list.children[2].checked, false);
});

test("ordered list start number", () => {
  const doc = root("3. third\n4. fourth");
  const list = doc.findChild(NodeType.OrderedList)!;
  assertEquals(list.startNum, 3);
  assertEquals(list.children.length, 2);
});

test("list item startsWithBold", () => {
  const doc = root("- **bold** rest");
  const item = doc.findChild(NodeType.UnorderedList)!.children[0];
  assertEquals(item.startsWithBold, true);
});

test("table basic", () => {
  const doc = root("| a | b |\n|---|---|\n| 1 | 2 |");
  const table = doc.findChild(NodeType.Table)!;
  assertEquals(table.children.length, 2);
  assertEquals(table.children[0].isTableHeader, true);
  assertEquals(table.children[0].children.length, 2);
});

test("thematic break variants", () => {
  for (const src of ["---", "***", "___", "- - -"]) {
    assertEquals(
      root(src).findChild(NodeType.ThematicBreak) !== undefined,
      true,
      src,
    );
  }
});

// ── Parser: inline ──────────────────────────────────────────────────────────

test("inline emphasis strong code", () => {
  const doc = root("a *i* b **s** c `k`");
  const p = doc.findChild(NodeType.Paragraph)!;
  const kinds = p.children.map((c) => c.type);
  assert(kinds.includes(NodeType.Emphasis));
  assert(kinds.includes(NodeType.Strong));
  assert(kinds.includes(NodeType.CodeSpan));
});

test("inline link, image, strikethrough, autolink", () => {
  const doc = root(
    "see [t](http://x.com) ![alt](http://y.png) ~~gone~~ <http://z.com> <a@b.com>",
  );
  const p = doc.findChild(NodeType.Paragraph)!;
  const types = new Set(p.children.map((c) => c.type));
  assert(types.has(NodeType.Link));
  assert(types.has(NodeType.Image));
  assert(types.has(NodeType.Strikethrough));
  assertEquals(
    p.children.filter((c) => c.type === NodeType.Autolink).length,
    2,
  );
});

test("link title parsed", () => {
  const doc = root('[t](http://x.com "the title")');
  const link = doc.findChild(NodeType.Paragraph)!.findChild(NodeType.Link)!;
  assertEquals(link.url, "http://x.com");
  assertEquals(link.title, "the title");
});

test("speculative emphasis rewrite on stream", () => {
  // A trailing delimiter that cannot open emphasis stays literal, matching
  // the reference parser; only a *valid* unmatched opener is closed.
  assertEquals(parse("a_", streamOption()).textContent(), "a_\n");
  assertEquals(parse("a_", defaultOption()).textContent(), "a_\n");
  assertEquals(parse("a **", streamOption()).textContent(), "a **\n");
  // A valid opener with content after it is closed into the right node.
  const strong = parse("a **cool", streamOption()).findChild(
    NodeType.Paragraph,
  )!;
  assertEquals(strong.children[1].type, NodeType.Strong);
  assertEquals(strong.children[1].textContent(), "cool");
  const emph = parse("a *cool", streamOption()).findChild(NodeType.Paragraph)!;
  assertEquals(emph.children[1].type, NodeType.Emphasis);
  assertEquals(emph.children[1].textContent(), "cool");
});

test("speculative disabled by default", () => {
  const doc = parse("Hello **wor", defaultOption());
  const p = doc.findChild(NodeType.Paragraph)!;
  assertEquals(
    p.children.some((c) => c.type === NodeType.Strong),
    false,
  );
});

test("speculative table rewrite", () => {
  const doc = parse("| a | b", streamOption());
  const p = doc.findChild(NodeType.Paragraph);
  // The partial table paragraph is emptied so nothing renders.
  assert(!p || p.children.length === 0);
});

test("latex preprocessing", () => {
  const doc = root("$$\\dfrac{1}{2}$$");
  const code = doc.findChild(NodeType.FencedCodeBlock)!;
  assertEquals(code.language, "blockmath");
  assertEquals(code.code, "\\frac{1}{2}");

  const inline = root("value $\\boxed{x}$ here");
  const p = inline.findChild(NodeType.Paragraph)!;
  assert(
    p.children.some((c) => c.type === NodeType.CodeSpan && c.text === "${x}$"),
  );
});

test("computeIDs and textContent", () => {
  const doc = root("# Title\n\nPara.");
  computeIDs(doc);
  assertEquals(doc.id, "0");
  assertEquals(doc.children[0].id, "0-0");
  assertEquals(doc.children[1].id, "0-1");
  assertEquals(doc.children[0].textContent(), "Title\n");
});

test("empty and blank input", () => {
  assertEquals(root("").children.length, 0);
  assertEquals(root("\n\n").children.length, 0);
});

// ── Renderer ────────────────────────────────────────────────────────────────

test("render heading golden", () => {
  const out = gsmRender("# Hello **world**", 30);
  // The heading style is re-opened after the bold span's reset; without it the
  // heading lost its colour for everything following the span.
  assertEquals(
    out.replaceAll("\x1b", "\\e"),
    "\\e[1m\\e[96m# Hello \\e[1mworld\\e[0m\\e[1m\\e[96m\\e[0m\n\n",
  );
  assertEquals(stripANSI(out), "# Hello world\n\n");
});

test("render unordered list with task golden", () => {
  const out = gsmRender("- a\n- [x] b", 30);
  assertEquals(stripANSI(out), "• a\n☑ b\n\n");
  assertEquals(
    out.replaceAll("\x1b", "\\e"),
    "\\e[93m• \\e[0ma\n\\e[32m☑ \\e[0mb\n\n",
  );
});

test("list continuations stay compact with the TUI theme", () => {
  // The TUI renders wrapped list continuations as one logical row; the default
  // theme's lineSpacing would otherwise leave indented blank rows between them.
  const out = stripANSI(
    gsmRender(
      "- a long list item that wraps onto continuation lines without gaps",
      20,
      { ...defaultTheme(), lineSpacing: 0 },
    ),
  );
  const lines = out.trimEnd().split("\n");
  assert(lines.length > 1, out);
  assertEquals(
    lines.some((line) => line.trim() === ""),
    false,
    out,
  );
  for (const line of lines) {
    assert(visualWidth(line) <= 20, `line too wide: ${JSON.stringify(line)}`);
  }
});

test("render ordered list has no trailing blank line (Go quirk)", () => {
  const out = gsmRender("3. third\n4. fourth", 20);
  assertEquals(
    out.replaceAll("\x1b", "\\e"),
    "\\e[93m3. \\e[0mthird\n\\e[93m4. \\e[0mfourth\n",
  );
});

test("render blockquote golden", () => {
  assertEquals(stripANSI(gsmRender("> q", 30)), "│ q\n\n");
});

test("render table golden", () => {
  const out = stripANSI(gsmRender("| a | b |\n|---|---|\n| 1 | 2 |", 30));
  assertEquals(
    out,
    "┌─────┬─────┐\n│ a   │ b   │\n├─────┼─────┤\n│ 1   │ 2   │\n└─────┴─────┘\n\n",
  );
});

test("render thematic break golden", () => {
  assertEquals(stripANSI(gsmRender("---", 30)), "─".repeat(28) + "\n\n");
});

test("render code block with CJK width", () => {
  const out = stripANSI(gsmRender("```\n日本\n```", 30));
  const lines = out.split("\n");
  // Code blocks are unboxed: one full-width separator above and below.
  assertEquals(visualWidth(lines[0]), 30);
  assert(lines[1].includes("日本"));
  assertEquals(visualWidth(lines[2]), 30);
});

test("render paragraph wrapping", () => {
  const out = stripANSI(
    gsmRender("The quick brown fox jumps over the lazy", 12),
  );
  for (const line of out.trimEnd().split("\n")) {
    assert(visualWidth(line) <= 12, `line too wide: ${JSON.stringify(line)}`);
  }
});

test("render image placeholder", () => {
  const out = stripANSI(gsmRender("![alt](http://y.png)", 40));
  assert(out.includes("🖼 alt"));
  assert(out.includes("(http://y.png)"));
});

test("renderer themes are defined", () => {
  assert(defaultTheme().heading.length > 0);
  assert(lightTheme().heading.length > 0);
  assertEquals(new Renderer(undefined, 0).width, 80);
});

test("stripANSI", () => {
  assertEquals(stripANSI("\x1b[1mhello\x1b[0m"), "hello");
  assertEquals(stripANSI("\x1b[38;5;200mx"), "x");
  assertEquals(stripANSI("plain"), "plain");
  assertEquals(stripANSI(""), "");
});

test("visualWidth", () => {
  assertEquals(visualWidth("abc"), 3);
  assertEquals(visualWidth("\x1b[1mab\x1b[0m"), 2);
  assertEquals(visualWidth("日本"), 4);
  assertEquals(visualWidth("a🎉"), 3);
  assertEquals(visualWidth(""), 0);
});

test("wrapANSI word boundary", () => {
  assertEquals(wrapANSI("one two three", 7, "", 0), "one two\nthree");
  assertEquals(wrapANSI("one two three", 7, "", 1), "one two\n\nthree");
  assertEquals(wrapANSI("hello", 80, "", 0), "hello");
  assertEquals(wrapANSI("", 80, "", 0), "");
});

test("wrapANSI splits overlong words instead of overflowing", () => {
  // A space-free CJK run and a single long styled span are both wider than
  // the wrap width; every produced line must fit inside it.
  for (const text of [
    "这是一段中文里没有空格换行的长句子需要按单元格切开",
    "\x1b[1m这是一个很长的加粗span跨越多个换行宽度才结束\x1b[0m尾",
  ]) {
    for (const line of wrapANSI(text, 10, "", 0).split("\n")) {
      assert(visualWidth(line) <= 10, `overflow: ${JSON.stringify(line)}`);
    }
  }
});

test("wrapANSI re-opens the style state at each continuation line", () => {
  // The trailing reset belongs to the end of the code span, so the line that
  // starts with "width" must still re-open the span's colour; a snapshot
  // taken after the word's escapes were consumed used to render it plain.
  const text =
    "text with \x1b[91ma very long inline code span that itself exceeds the wrap width\x1b[0m tail";
  const lines = wrapANSI(text, 20, "", 0).split("\n");
  const widthLine = lines.find((l) => l.includes("width"));
  assert(widthLine !== undefined && widthLine.startsWith("\x1b[91m"));
  // Mid-span continuations keep the bold state too.
  const boldLines = wrapANSI(
    "plain \x1b[1mbold words that must stay bold across the wrap\x1b[0m end",
    20,
    "",
    0,
  ).split("\n");
  for (const line of boldLines) {
    if (visualWidth(stripANSI(line)) === 0) continue;
    const isMidSpan =
      /\b(words|must|stay|bold|across|the|wrap)\b/.test(stripANSI(line)) &&
      !stripANSI(line).startsWith("plain");
    if (isMidSpan) assert(line.includes("\x1b[1m"), JSON.stringify(line));
  }
});

// ── Terminal style state ────────────────────────────────────────────────────

/**
 * Replays the SGR sequences of a rendered string the way a terminal would and
 * returns the style attributes still active after each line. Anything non-empty
 * means that line bleeds into whatever is printed next.
 */
function openStyleAfterEachLine(out: string): string[][] {
  let open = new Set<string>();
  const result: string[][] = [];
  for (const line of out.split("\n")) {
    for (const m of line.matchAll(/\x1b\[([0-9;]*)m/g)) {
      const body = m[1];
      if (body === "" || body === "0") open = new Set();
      else for (const attr of body.split(";")) open.add(attr);
    }
    result.push([...open]);
  }
  return result;
}

test("no rendered row leaves a style open", () => {
  const sources = [
    "hello `xx` world",
    "# Heading `code` and **bold** tail",
    "> quote `code` and **bold** tail",
    "| `h1` | h2 |\n|---|---|\n| a | b |",
    "`aaaa bbbb cccc dddd eeee ffff gggg` tail",
    "para with **bold that wraps across many lines to force a mid-style break** tail",
    "- item `code` that is long enough to wrap onto a continuation row",
    "[link `c`](http://x) tail",
  ];
  for (const src of sources) {
    for (const width of [20, 40]) {
      for (const [label, out] of [
        ["full", gsmRender(src, width)],
        ["stream", gsmRender(src, width, defaultTheme())],
      ] as const) {
        openStyleAfterEachLine(out).forEach((open, i) => {
          assertEquals(
            open,
            [],
            `${label} width ${width} ${JSON.stringify(src)} line ${i} leaves {${open.join(",")}} open`,
          );
        });
      }
    }
  }
});

test("a block style survives a nested inline span", () => {
  // The heading/quote/table-header style must still apply to the text after an
  // inline span closed; the span's reset used to drop it for the rest of the row.
  const heading = gsmRender("# H `c` tail", 40);
  assert(
    heading.includes("\x1b[0m\x1b[1m\x1b[96m tail"),
    `heading style not re-opened: ${JSON.stringify(heading)}`,
  );
  const quote = gsmRender("> q `c` tail", 40);
  assert(
    quote.includes("\x1b[0m\x1b[3m\x1b[90m tail"),
    `quote style not re-opened: ${JSON.stringify(quote)}`,
  );
  const header = gsmRender("| `h1` | h2 |\n|---|---|\n| a | b |", 40);
  assert(
    header.includes("\x1b[0m\x1b[1m\x1b[97m  "),
    `table header style not re-opened: ${JSON.stringify(header)}`,
  );
});

test("a link URL does not drop the enclosing span", () => {
  const out = gsmRender("**bold [l](http://x) tail** after", 60);
  assert(
    out.includes("\x1b[0m\x1b[1m tail"),
    `enclosing bold lost after link: ${JSON.stringify(out)}`,
  );
});

// ── Width model ─────────────────────────────────────────────────────────────

test("visualWidth agrees with the terminal's own measurement", () => {
  // The TUI hands rendered rows to Ink, which re-wraps any row it measures as
  // too wide. tsm must therefore never measure a row narrower than Ink does.
  const samples = [
    "abc",
    "日本",
    "a🎉",
    "☑ ☐ • │ ─ ┌ ┼",
    "⚠ warning ✔ ok ▶ go ▪ dot",
    "★ ☆ ● ○ ■ □ ▪ ▸ ❯ ↳ → …",
    "© ® ™ ℹ ↔ ↕",
    "1️⃣ #️⃣ *️⃣ 🇨🇳 👨‍💻 🖼️ 👍🏽 ❤️",
    "混合 mixed `行内代码` 混排 1234567890",
    "e\u0301 a\u200db",
  ];
  for (const s of samples) {
    assertEquals(
      visualWidth(s) >= stringWidth(s),
      true,
      `under-count for ${JSON.stringify(s)}: tsm=${visualWidth(s)} ink=${stringWidth(s)}`,
    );
  }
});

test("emoji and wide rows never exceed the render width", () => {
  const sources = [
    "☑ ☑ ☑ ☑ ☑ ☑ ☑ ☑ ☑ ☑ ☑ ☑",
    "> quote `code` with ⚠ warning ✔ ok ▶ go ▪ dot",
    "emoji 🎉 in `code` and 🚀 text that keeps going",
    "★ ☆ ● ○ ■ □ ▪ ▸ ❯ ↳ → …",
  ];
  for (const src of sources) {
    for (const width of [20, 30, 40, 60]) {
      for (const line of gsmRender(src, width).split("\n")) {
        assert(
          visualWidth(line) <= width,
          `too wide at ${width}: ${JSON.stringify(line)}`,
        );
      }
    }
  }
});

test("task list continuations hang under the checkbox", () => {
  const out = stripANSI(
    gsmRender("- [x] a task item long enough to wrap onto a second row", 20, {
      ...defaultTheme(),
      lineSpacing: 0,
    }),
  );
  const lines = out.split("\n").filter((l) => l !== "");
  assert(lines.length > 1, out);
  for (const line of lines.slice(1)) {
    assertEquals(
      line.slice(0, 2),
      "  ",
      `continuation misaligned: ${JSON.stringify(line)}`,
    );
  }
});

// ── gsm streaming facade ────────────────────────────────────────────────────

test("createStream default width and empty output", () => {
  const s = createStream(0);
  assertEquals(s.output(), "");
  s.update("# hi");
  assert(s.output().includes("# hi"));
});

test("stream preserves Unicode order for SSE text", () => {
  const sseText =
    "已改回 `https://se.lab.bza.edu.cn`,编译通过。\n\n现在 baseURL 默认是 `https://se.lab.bza.edu.cn`,仍保留了 `OSCANNER_BASE_URL` 环境变量覆盖能力。";
  const expectedInOrder = [
    "已改回",
    "https://se.lab.bza.edu.cn",
    "编译通过。",
    "现在 baseURL 默认是",
    "OSCANNER_BASE_URL",
    "环境变量覆盖能力",
  ];
  const s = createStream(80);
  const runes = Array.from(sseText);
  let accumulated = "";
  for (let i = 0; i < runes.length; i += 7) {
    accumulated += runes.slice(i, i + 7).join("");
    s.update(accumulated);
    const out = stripANSI(s.output());
    // The stream must never emit invalid UTF-8 (i.e. never split a surrogate
    // pair or a code point).
    assert(
      !out.includes("\uFFFD"),
      `stream output should stay valid UTF-8: ${JSON.stringify(out)}`,
    );
  }
  const final = stripANSI(s.output()).replace(/\s+/g, "");
  let last = -1;
  for (const part of expectedInOrder) {
    const idx = final.indexOf(part.replace(/\s+/g, ""));
    assert(idx >= 0, `missing fragment ${JSON.stringify(part)}`);
    assert(idx >= last, `reordered fragment ${JSON.stringify(part)}`);
    last = idx;
  }
});

// ── Reference-parity regressions ────────────────────────────────────────────
// These lock in behavior ported from the current Go reference.

test("<br> variants become hard breaks in paragraphs", () => {
  for (const tag of ["<br>", "<BR/>", "<Br />"]) {
    assertEquals(
      stripANSI(gsmRender(`甲乙${tag}${tag}丙丁`, 4)),
      "甲乙\n\n丙丁\n\n",
    );
  }
  // Code spans, fenced blocks, and escaped tags stay literal.
  for (const src of ["`<br>`", "```\n<br>\n```", "\\<br>"]) {
    assert(stripANSI(gsmRender(src, 80)).includes("<br>"), src);
  }
  assertEquals(stripANSI(gsmRender("<break> <br", 80)), "<break> <br\n\n");
});

test("table cells split on <br> and align per line", () => {
  const out = stripANSI(
    gsmRender("| A | B |\n|---|---|\n| <br>甲乙<br>**丙**<br> | X |", 80),
  );
  assert(
    out.includes(
      "│      │ X   │\n│ 甲乙 │     │\n│ 丙   │     │\n│      │     │",
    ),
    out,
  );
});

test("table column alignment", () => {
  const out = stripANSI(
    gsmRender("| l | c | r |\n|:---|:---:|---:|\n| a | b | c |", 30),
  );
  assertEquals(
    out,
    "┌─────┬─────┬─────┐\n│ l   │  c  │   r │\n├─────┼─────┼─────┤\n│ a   │  b  │   c │\n└─────┴─────┴─────┘\n\n",
  );
});

test("table columns use the widest line of a multi-line cell", () => {
  const out = stripANSI(
    gsmRender("| short | v |\n|---|---|\n| 长\n\n线 | x |", 30),
  );
  for (const line of out.trimEnd().split("\n")) {
    assert(visualWidth(line) <= 30, `too wide: ${JSON.stringify(line)}`);
  }
});

test("inline math is preprocessed per block", () => {
  const doc = root("value $\\boxed{x}$ here");
  const p = doc.findChild(NodeType.Paragraph)!;
  assert(
    p.children.some((c) => c.type === NodeType.CodeSpan && c.text === "${x}$"),
  );
  // Currency-like pairs and escaped dollars stay literal.
  const currency = stripANSI(gsmRender("costs $5 and $ done", 80));
  assert(currency.includes("$5 and $"), currency);
  const escaped = stripANSI(gsmRender("costs \\$5", 80));
  assert(escaped.includes("$5"));
});

test("CRLF and BOM are normalized", () => {
  assertEquals(
    stripANSI(gsmRender("line1\r\nline2\r\n", 20)),
    "line1\nline2\n\n",
  );
  const doc = root("\ufeff# heading");
  assertEquals(doc.findChild(NodeType.Heading)!.textContent(), "heading\n");
});

test("emphasis is rune-aware", () => {
  // snake_case stays literal, `_重点_` opens next to full-width punctuation,
  // and 2 * 3 * 4 does not become emphasis.
  assertEquals(
    stripANSI(gsmRender("snake_case and __dunder__", 80)),
    "snake_case and dunder\n\n",
  );
  const cjk = stripANSI(gsmRender("_重点_，全角", 80));
  assert(cjk.includes("重点"));
  assertEquals(stripANSI(gsmRender("2 * 3 * 4", 80)), "2 * 3 * 4\n\n");
});

test("code blocks expand tabs and stay unboxed", () => {
  const out = stripANSI(gsmRender("```\n\ta\n{ tab}\n```", 30));
  assert(out.includes("        a"), JSON.stringify(out));
  assertEquals(out.includes("│"), false);
  assertEquals(visualWidth(out.split("\n")[0]), 30);
});

// ── Intentional deviation from the Go original ──────────────────────────────
//
// The Go reference reads escapes byte-wise; this port is code-point based. It
// matches the reference for ASCII punctuation (`\*` renders `*`) and preserves
// a literal backslash before letters or multibyte characters, as in `C:\资料`.
test("escaping punctuation and multibyte characters", () => {
  assertEquals(stripANSI(gsmRender("\\*", 20)), "*\n\n");
  assertEquals(stripANSI(gsmRender("\\本", 20)), "\\本\n\n");
});
