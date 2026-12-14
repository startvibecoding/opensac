//
// CommonMark-compatible Markdown parser. Mirrors the Go reference
// (github.com/startvibecoding/GoStreamingMarkdown/parser) including its
// Preprocess (LaTeX) → Parse → Rewrite (speculative emphasis/table) stages.

import { computeIDs, createNode, Node, NodeType } from "./node.ts";

// ── Preprocessor (LaTeX) ────────────────────────────────────────────────────

const reBoxed = /\\boxed\s*\{/g;
const reDfrac = /\\dfrac/g;
const reTfrac = /\\tfrac/g;
const rePrime = /'/g;
const reOverright = /\\overrightarrow/g;
const reImplies = /\\implies/g;
const reHarpoons = /\\rightleftharpoons/g;
const reDots = /\\dots/g;
const reBracketSz = /\\(?:big|Big|bigg|Bigg)[lr]?/g;

function filterLatexSyntax(s: string): string {
  s = s.replace(reBoxed, "{");
  s = s.replace(reDfrac, "\\frac");
  s = s.replace(reTfrac, "\\frac");
  s = s.replace(rePrime, "\\prime");
  s = s.replace(reOverright, "\\vec");
  s = s.replace(reImplies, "\\Rightarrow");
  s = s.replace(reHarpoons, "\\Leftrightarrow");
  s = s.replace(reDots, "\\ldots");
  s = s.replace(reBracketSz, "");
  return s;
}

/**
 * Rewrites `$$...$$` and `\[...\]` block math into fenced `blockmath` code
 * blocks, skipping fenced code blocks and indented code so their contents stay
 * literal. Math must be the only thing on its line(s), as before.
 */
function preprocessBlockMath(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = fenceMarker(line);
    if (fence) {
      out.push(line);
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        out.push(cur);
        i++;
        if (isFenceClose(cur, fence.ch, fence.len)) break;
      }
      continue;
    }
    const math = blockMathSpan(lines, i);
    if (math) {
      out.push("```blockmath");
      out.push(filterLatexSyntax(math.code).trim());
      out.push("```");
      i = math.end + 1;
      continue;
    }
    out.push(line);
    i++;
  }
  return out;
}

/** Reports whether `line` opens a ``` or ~~~ fence. */
function fenceMarker(line: string): { ch: string; len: number } | undefined {
  const trimmed = trimLeftWhitespace(line);
  if (trimmed.length < 3) return undefined;
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return undefined;
  let n = 0;
  while (n < trimmed.length && trimmed[n] === ch) n++;
  if (n < 3) return undefined;
  return { ch, len: n };
}

function isFenceClose(line: string, ch: string, minLen: number): boolean {
  const trimmed = trimLeftWhitespace(line);
  let n = 0;
  while (n < trimmed.length && trimmed[n] === ch) n++;
  return n >= minLen && trimmed.slice(n).trim() === "";
}

/**
 * Detects a `$$...$$` or `\[...\]` block starting at `lines[start]` and returns
 * its inner text and the index of the closing line.
 */
function blockMathSpan(
  lines: string[],
  start: number,
): { code: string; end: number } | undefined {
  if (isIndentedCodeStart(lines[start])) return undefined;
  const trimmed = lines[start].trim();
  let closer: string;
  if (trimmed.startsWith("$$")) closer = "$$";
  else if (trimmed.startsWith("\\[")) closer = "\\]";
  else return undefined;

  const rest = trimmed.slice(2);
  const idx = rest.indexOf(closer);
  if (idx >= 0) {
    if (rest.slice(idx + 2).trim() !== "") return undefined;
    return { code: rest.slice(0, idx), end: start };
  }

  const parts: string[] = [rest];
  for (let j = start + 1; j < lines.length; j++) {
    // Never let a math block swallow a code fence.
    if (fenceMarker(lines[j])) return undefined;
    const close = lines[j].indexOf(closer);
    if (close >= 0) {
      if (lines[j].slice(close + 2).trim() !== "") return undefined;
      parts.push(lines[j].slice(0, close));
      return { code: parts.join("\n"), end: j };
    }
    parts.push(lines[j]);
  }
  return undefined;
}

/**
 * Rewrites `$...$` and `\(...\)` inline math outside inline code spans. This
 * runs per inline block (not over the whole document) so multi-line spans
 * inside paragraphs and list continuations stay one formula.
 */
function preprocessInlineMath(s: string): string {
  let out = "";
  let i = 0;
  scan: while (i < s.length) {
    // Copy inline code spans verbatim.
    if (s[i] === "`") {
      let run = 0;
      while (i + run < s.length && s[i + run] === "`") run++;
      const end = findCodeSpanEnd(s, i + run, run);
      if (end >= 0) {
        out += s.slice(i, end);
        i = end;
      } else {
        out += s.slice(i, i + run);
        i += run;
      }
      continue;
    }

    // \( ... \)
    if (s[i] === "\\" && i + 1 < s.length && s[i + 1] === "(") {
      const rel = s.slice(i + 2).indexOf("\\)");
      if (rel >= 0) {
        const end = i + 4 + rel;
        out += "`" + filterLatexSyntax(s.slice(i, end)) + "`";
        i = end;
        continue;
      }
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Escaped characters (including \$) stay as-is for the inline parser.
    if (s[i] === "\\" && i + 1 < s.length) {
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (s[i] === "$") {
      for (let end = i + 1; end < s.length && s[end] !== "\n"; end++) {
        if (s[end] !== "$" || isEscapedAt(s, end)) continue;
        const inner = s.slice(i + 1, end);
        if (looksLikeInlineMath(inner)) {
          out += "`$" + filterLatexSyntax(inner) + "$`";
          i = end + 1;
          continue scan;
        }
        break;
      }
    }

    out += s[i];
    i++;
  }
  return out;
}

/** Returns the index just past the closing run of `n` backticks, or -1. */
function findCodeSpanEnd(s: string, from: number, n: number): number {
  let i = from;
  while (i < s.length) {
    if (s[i] !== "`") {
      i++;
      continue;
    }
    let run = 0;
    while (i + run < s.length && s[i + run] === "`") run++;
    if (run === n) return i + run;
    i += run;
  }
  return -1;
}

/**
 * Rejects currency-like pairs such as `$5 and $` while accepting real math
 * (no leading/trailing spaces, no nested delimiters).
 */
function looksLikeInlineMath(inner: string): boolean {
  if (inner === "" || inner.trim() !== inner) return false;
  return !inner.includes("`");
}

// ── Speculative Rewriting ───────────────────────────────────────────────────

function rewriteSpeculative(doc: Node): void {
  rewriteSpeculativeEmphasis(doc);
  rewriteSpeculativeTable(doc);
}

function delimiterWidth(s: string): number {
  switch (s) {
    case "*":
    case "_":
      return 1;
    case "**":
    case "__":
      return 2;
  }
  return 0;
}

function findRightmostInlineContainer(n: Node): Node | undefined {
  const leaf = n.rightmostDescendant();
  let p: Node | undefined = leaf;
  while (p) {
    if (
      p.type === NodeType.Paragraph ||
      p.type === NodeType.Heading ||
      p.type === NodeType.TableCell
    ) {
      return p;
    }
    p = p.parent;
  }
  return undefined;
}

function hasInlineContent(nodes: Node[]): boolean {
  for (const n of nodes) {
    if (n.textContent().trim() !== "") return true;
  }
  return false;
}

/**
 * Closes emphasis that is still open at the end of a streamed document, so a
 * partially streamed `**bold` renders formatted instead of flickering between
 * literals and formatted text.
 */
function rewriteSpeculativeEmphasis(doc: Node): void {
  const container = findRightmostInlineContainer(doc);
  if (!container) return;
  for (;;) {
    let idx = -1;
    for (let i = container.children.length - 2; i >= 0; i--) {
      const child = container.children[i];
      if (
        child.type !== NodeType.Text ||
        !child.openDelimiter ||
        delimiterWidth(child.text) === 0
      ) {
        continue;
      }
      if (!hasInlineContent(container.children.slice(i + 1))) continue;
      idx = i;
      break;
    }
    if (idx < 0) return;
    wrapTrailingInline(container, idx);
  }
}

function wrapTrailingInline(parent: Node, idx: number): void {
  const delim = parent.children[idx];
  const node =
    delimiterWidth(delim.text) === 2
      ? createNode(NodeType.Strong)
      : createNode(NodeType.Emphasis);
  for (const child of parent.children.slice(idx + 1)) node.append(child);
  parent.children = parent.children.slice(0, idx);
  node.parent = parent;
  parent.children.push(node);
}

function rewriteSpeculativeTable(doc: Node): void {
  const para = findRightmostParagraph(doc);
  if (!para) return;
  let text = "";
  for (const child of para.children) {
    if (child.type === NodeType.SoftBreak) text += "\n";
    else text += child.textContent();
  }
  if (isPartialTable(text)) {
    // Nothing should render while the table is still half-formed.
    para.children = [];
  }
}

function findRightmostParagraph(n: Node): Node | undefined {
  const leaf = n.rightmostDescendant();
  let p: Node | undefined = leaf;
  while (p) {
    if (p.type === NodeType.Paragraph) return p;
    p = p.parent;
  }
  return undefined;
}

const reTableSeparatorChars = /^[|:\- \t]+$/;

function isPartialTable(text: string): boolean {
  const lines = text.trim().split("\n");
  if (lines.length === 0) return false;
  if (lines.length === 1) {
    const trimmed = lines[0].trim();
    return trimmed.length > 1 && trimmed[0] === "|";
  }
  if (lines.length === 2) {
    const first = lines[0].trim();
    const second = lines[1].trim();
    if (first.length > 0 && first[0] === "|") {
      if (second !== "" && reTableSeparatorChars.test(second)) return true;
    }
  }
  return false;
}

// ── Public API ──────────────────────────────────────────────────────────────

/** Controls parsing behavior. */
export interface ParseOption {
  speculativeRewrite: boolean;
  preprocessLaTeX: boolean;
}

/** Returns sensible defaults. */
export function defaultOption(): ParseOption {
  return { speculativeRewrite: false, preprocessLaTeX: true };
}

/** Returns options suitable for streaming/incremental rendering. */
export function streamOption(): ParseOption {
  return { speculativeRewrite: true, preprocessLaTeX: true };
}

/** Parses markdown text into an AST. */
export function parse(src: string, opt: ParseOption): Node {
  src = src.startsWith("\ufeff") ? src.slice(1) : src;
  let lines = splitLines(src);
  if (opt.preprocessLaTeX) lines = preprocessBlockMath(lines);
  const doc = parseDocument(lines, opt.preprocessLaTeX);
  if (opt.speculativeRewrite) rewriteSpeculative(doc);
  computeIDs(doc);
  return doc;
}

/** Splits on LF after normalizing CRLF/CR, so Windows input leaves no `\r`. */
function splitLines(s: string): string[] {
  s = s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return s.split("\n");
}

function parseDocument(lines: string[], inlineMath: boolean): Node {
  const bp = new BlockParser(lines);
  bp.inlineMath = inlineMath;
  const doc = createNode(NodeType.Document);
  bp.parseBlocks(doc);
  return doc;
}

function trimLeftWhitespace(s: string): string {
  let i = 0;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  return s.slice(i);
}

/** Removes leading space characters (Go strings.TrimLeft(s, " ")). */
function trimLeftSpaces(s: string): string {
  let i = 0;
  while (i < s.length && s[i] === " ") i++;
  return s.slice(i);
}

// ── Block Parser ────────────────────────────────────────────────────────────

class BlockParser {
  #lines: string[];
  pos = 0;
  quoteDepth = 0;
  inlineMath = false;

  constructor(lines: string[]) {
    this.#lines = lines;
  }

  get lines(): string[] {
    return this.#lines;
  }

  parseBlocks(parent: Node): void {
    while (this.pos < this.#lines.length) {
      const start = this.pos;
      this.parseBlock(parent);
      if (this.pos === start) {
        // A block parser must always consume input; keep the line as literal
        // text instead of spinning forever.
        const text = this.#lines[this.pos].trim();
        if (text !== "") {
          const para = createNode(NodeType.Paragraph);
          const tn = createNode(NodeType.Text);
          tn.text = this.#lines[this.pos];
          para.append(tn);
          parent.append(para);
        }
        this.pos++;
      }
    }
  }

  private parseBlock(parent: Node): void {
    if (this.pos >= this.#lines.length) return;
    const line = this.#lines[this.pos];
    const trimmed = trimLeftSpaces(line);

    // Blank line, including lines that only contain tabs.
    if (line.trim() === "") {
      this.pos++;
      return;
    }
    if (isThematicBreak(trimmed)) {
      parent.append(createNode(NodeType.ThematicBreak));
      this.pos++;
      return;
    }
    const heading = this.tryParseHeading();
    if (heading.node) {
      this.pos += heading.consumed;
      parent.append(heading.node);
      return;
    }
    if (isFenceStart(trimmed)) {
      this.parseFencedCodeBlock(parent, trimmed[0]);
      return;
    }
    if (trimmed[0] === ">") {
      this.parseBlockquote(parent, this.quoteDepth);
      return;
    }
    if (isUnorderedListStart(trimmed)) {
      this.parseUnorderedList(parent);
      return;
    }
    if (isOrderedListStart(trimmed)) {
      this.parseOrderedList(parent);
      return;
    }
    if (this.isTableStart()) {
      this.parseTable(parent);
      return;
    }
    if (isIndentedCodeStart(line)) {
      this.parseIndentedCodeBlock(parent);
      return;
    }
    this.parseParagraph(parent);
  }

  private tryParseHeading(): { node?: Node; consumed: number } {
    const line = this.#lines[this.pos];

    // Up to three leading spaces are allowed; four means indented code.
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    if (indent > 3) return { consumed: 0 };

    let i = indent;
    while (i < line.length && line[i] === "#") i++;
    const level = i - indent;
    if (level === 0 || level > 6) return { consumed: 0 };
    if (i < line.length && line[i] !== " " && line[i] !== "\t") {
      return { consumed: 0 };
    }
    let j = i;
    while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
    let text = line.slice(j).trimEnd();

    // Remove a closing hash sequence only when whitespace precedes it, so "# C#"
    // keeps its trailing hash.
    let k = text.length;
    while (k > 0 && text[k - 1] === "#") k--;
    if (
      k < text.length &&
      (k === 0 || text[k - 1] === " " || text[k - 1] === "\t")
    ) {
      text = text.slice(0, k).trimEnd();
    }

    const node = createNode(NodeType.Heading);
    node.level = level;
    this.parseInline(node, text);
    return { node, consumed: 1 };
  }

  private parseFencedCodeBlock(parent: Node, fenceChar: string): void {
    const firstLine = this.#lines[this.pos];
    const trimmed = trimLeftSpaces(firstLine);
    let fenceLen = 0;
    while (fenceLen < trimmed.length && trimmed[fenceLen] === fenceChar) {
      fenceLen++;
    }
    const info = trimmed.slice(fenceLen).trim();
    let lang: string;
    const idx = info.search(/[ \t]/);
    if (idx >= 0) lang = info.slice(0, idx);
    else lang = info;
    this.pos++;

    const codeLines: string[] = [];
    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      if (isFenceClose(line, fenceChar, fenceLen)) {
        this.pos++;
        break;
      }
      codeLines.push(line);
      this.pos++;
    }

    const node = createNode(NodeType.FencedCodeBlock);
    node.language = lang;
    node.code = codeLines.join("\n");
    parent.append(node);
  }

  private parseIndentedCodeBlock(parent: Node): void {
    const codeLines: string[] = [];
    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      if (line.trim() === "") {
        let peek = this.pos + 1;
        while (peek < this.#lines.length && this.#lines[peek].trim() === "") {
          peek++;
        }
        if (
          peek < this.#lines.length &&
          isIndentedCodeStart(this.#lines[peek])
        ) {
          codeLines.push("");
          this.pos++;
          continue;
        }
        break;
      }
      if (!isIndentedCodeStart(line)) break;
      if (line.length >= 4 && line.slice(0, 4) === "    ") {
        codeLines.push(line.slice(4));
      } else if (line[0] === "\t") {
        codeLines.push(line.slice(1));
      } else {
        codeLines.push(line);
      }
      this.pos++;
    }
    if (codeLines.length === 0) return;
    const node = createNode(NodeType.IndentedCodeBlock);
    node.code = codeLines.join("\n");
    parent.append(node);
  }

  private parseBlockquote(parent: Node, depth: number): void {
    const node = createNode(NodeType.Blockquote);
    node.quoteLevel = depth;

    const innerLines: string[] = [];
    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      const trimmed = trimLeftSpaces(line);
      if (trimmed === "") {
        if (this.pos + 1 < this.#lines.length) {
          const nextTrim = trimLeftSpaces(this.#lines[this.pos + 1]);
          if (nextTrim.length > 0 && nextTrim[0] === ">") {
            this.pos++;
            innerLines.push("");
            continue;
          }
        }
        break;
      }
      if (trimmed[0] !== ">") break;
      let content = trimmed.slice(1);
      if (content.length > 0 && content[0] === " ") content = content.slice(1);
      innerLines.push(content);
      this.pos++;
    }

    // Recursively parse inner content; nested quotes get depth+1.
    const subParser = new BlockParser(innerLines);
    subParser.quoteDepth = depth + 1;
    subParser.inlineMath = this.inlineMath;
    subParser.parseBlocks(node);
    parent.append(node);
  }

  private parseUnorderedList(parent: Node): void {
    const node = createNode(NodeType.UnorderedList);
    node.ordered = false;

    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      const trimmed = trimLeftSpaces(line);
      if (trimmed === "") {
        if (
          this.pos + 1 < this.#lines.length &&
          isUnorderedListStart(this.#lines[this.pos + 1])
        ) {
          this.pos++;
          continue;
        }
        break;
      }
      if (!isUnorderedListStart(trimmed)) break;
      this.parseListItem(node, trimmed.slice(2));
    }
    parent.append(node);
  }

  private parseOrderedList(parent: Node): void {
    const node = createNode(NodeType.OrderedList);
    node.ordered = true;
    let first = true;

    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      const trimmed = trimLeftSpaces(line);
      if (trimmed === "") {
        if (
          this.pos + 1 < this.#lines.length &&
          isOrderedListStart(this.#lines[this.pos + 1])
        ) {
          this.pos++;
          continue;
        }
        break;
      }
      if (!isOrderedListStart(trimmed)) break;
      const { num, content } = parseOrderedListStart(trimmed);
      if (first) {
        node.startNum = num;
        first = false;
      }
      this.parseListItem(node, content);
    }
    parent.append(node);
  }

  private parseListItem(list: Node, content: string): void {
    const item = createNode(NodeType.ListItem);
    if (
      content.startsWith("[ ] ") ||
      content.startsWith("[x] ") ||
      content.startsWith("[X] ")
    ) {
      item.isTaskItem = true;
      item.checked = content[1] !== " ";
      content = content.slice(4);
    }

    // Continuation lines belong to the same item; other block starts end it.
    const lines = [content];
    this.pos++;
    while (this.pos < this.#lines.length) {
      const line = trimLeftWhitespace(this.#lines[this.pos]);
      if (
        line === "" ||
        isUnorderedListStart(line) ||
        isOrderedListStart(line) ||
        isAtxHeading(line) ||
        isFenceStart(line) ||
        isThematicBreak(line) ||
        line[0] === ">" ||
        this.isTableStart()
      ) {
        break;
      }
      lines.push(line);
      this.pos++;
    }

    const para = createNode(NodeType.Paragraph);
    this.parseInline(para, lines.join("\n"));
    item.startsWithBold =
      para.children.length > 0 && para.children[0].type === NodeType.Strong;
    item.append(para);
    list.append(item);
  }

  private parseTable(parent: Node): void {
    const node = createNode(NodeType.Table);

    const headerCells = this.tableCells(this.#lines[this.pos]);
    this.pos++;

    if (
      this.pos < this.#lines.length &&
      isTableSeparator(this.#lines[this.pos])
    ) {
      node.align = tableAlignments(parseTableRow(this.#lines[this.pos]));
      this.pos++;
    }

    const rows: string[][] = [];
    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      const trimmed = line.trim();
      if (trimmed === "" || !trimmed.includes("|")) break;
      let cells = this.tableCells(line);
      while (cells.length < headerCells.length) cells.push("");
      if (cells.length > headerCells.length) {
        cells = cells.slice(0, headerCells.length);
      }
      rows.push(cells);
      this.pos++;
    }

    const headerNode = createNode(NodeType.TableRow);
    headerNode.isTableHeader = true;
    for (const cell of headerCells) {
      const cellNode = createNode(NodeType.TableCell);
      cellNode.isTableHeader = true;
      this.parseInline(cellNode, cell);
      headerNode.append(cellNode);
    }
    node.append(headerNode);

    for (const row of rows) {
      const rowNode = createNode(NodeType.TableRow);
      for (const cell of row) {
        const cellNode = createNode(NodeType.TableCell);
        this.parseInline(cellNode, cell);
        rowNode.append(cellNode);
      }
      node.append(rowNode);
    }
    parent.append(node);
  }

  private parseParagraph(parent: Node): void {
    const lines: string[] = [];
    while (this.pos < this.#lines.length) {
      const line = this.#lines[this.pos];
      const trimmed = line.trim();
      if (trimmed === "") break;
      if (isThematicBreak(trimmed)) break;
      if (isAtxHeading(trimmed)) break;
      if (isFenceStart(trimmed)) break;
      if (trimmed[0] === ">") break;
      if (isUnorderedListStart(trimmed)) break;
      if (isOrderedListStart(trimmed)) break;
      if (isIndentedCodeStart(line)) break;
      if (this.isTableStart()) break;
      lines.push(line);
      this.pos++;
    }
    if (lines.length === 0) {
      // Never return without consuming a line; parseBlocks relies on progress.
      lines.push(this.#lines[this.pos]);
      this.pos++;
    }
    const node = createNode(NodeType.Paragraph);
    this.parseInline(node, lines.join("\n"));
    parent.append(node);
  }

  private parseInline(parent: Node, text: string): void {
    if (this.inlineMath) text = preprocessInlineMath(text);
    parseInline(parent, text);
  }

  private tableCells(line: string): string[] {
    if (this.inlineMath) line = preprocessInlineMath(line);
    return parseTableRow(line);
  }

  private isTableStart(): boolean {
    const lines = this.#lines;
    const pos = this.pos;
    if (
      pos + 1 >= lines.length ||
      isIndentedCodeStart(lines[pos]) ||
      isIndentedCodeStart(lines[pos + 1])
    ) {
      return false;
    }
    const header = lines[pos].trim();
    if (!header.includes("|")) return false;
    if (!isTableSeparator(lines[pos + 1])) return false;
    return (
      this.tableCells(header).length === parseTableRow(lines[pos + 1]).length
    );
  }
}

// ── Block helpers ───────────────────────────────────────────────────────────

function isThematicBreak(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== "-" && ch !== "*" && ch !== "_") return false;
  let count = 0;
  for (const r of trimmed) {
    if (r === ch) count++;
    else if (r !== " " && r !== "\t") return false;
  }
  return count >= 3;
}

function isFenceStart(line: string): boolean {
  const trimmed = trimLeftSpaces(line);
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return false;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === ch) count++;
  return count >= 3;
}

function isIndentedCodeStart(line: string): boolean {
  if (line.length === 0) return false;
  if (line.length >= 4 && line.slice(0, 4) === "    ") return true;
  if (line[0] === "\t") return true;
  return false;
}

function isUnorderedListStart(line: string): boolean {
  const trimmed = trimLeftSpaces(line);
  if (trimmed.length < 2) return false;
  const ch = trimmed[0];
  if (ch !== "-" && ch !== "*" && ch !== "+") return false;
  return trimmed.length > 1 && (trimmed[1] === " " || trimmed[1] === "\t");
}

function isOrderedListStart(line: string): boolean {
  const trimmed = trimLeftSpaces(line);
  let i = 0;
  while (i < trimmed.length && trimmed[i] >= "0" && trimmed[i] <= "9") i++;
  if (i === 0 || i > 9 || i >= trimmed.length) return false;
  return (
    (trimmed[i] === "." || trimmed[i] === ")") &&
    i + 1 < trimmed.length &&
    trimmed[i + 1] === " "
  );
}

function parseOrderedListStart(line: string): { num: number; content: string } {
  const trimmed = trimLeftSpaces(line);
  let i = 0;
  while (i < trimmed.length && trimmed[i] >= "0" && trimmed[i] <= "9") i++;
  let num = 0;
  for (let j = 0; j < i; j++) {
    num = num * 10 + (trimmed.charCodeAt(j) - "0".charCodeAt(0));
  }
  const delimLen = 2;
  return { num, content: trimmed.slice(i + delimLen) };
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  let hasDash = false;
  let hasPipe = false;
  for (const r of trimmed) {
    if (r === "-") hasDash = true;
    else if (r === "|") hasPipe = true;
    else if (r !== " " && r !== ":") return false;
  }
  return hasDash && hasPipe;
}

/**
 * Splits a table row on unescaped pipes that are outside code spans; escapes
 * are preserved for the inline parser to resolve.
 */
function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.length > 0 && trimmed[0] === "|") trimmed = trimmed.slice(1);
  if (
    trimmed.length > 0 &&
    trimmed[trimmed.length - 1] === "|" &&
    !isEscapedAt(trimmed, trimmed.length - 1)
  ) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = "";
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
      cur += trimmed[i] + trimmed[i + 1];
      i += 2;
    } else if (trimmed[i] === "`") {
      let run = 0;
      while (i + run < trimmed.length && trimmed[i + run] === "`") run++;
      cur += trimmed.slice(i, i + run);
      i += run;
      const end = findCodeSpanEnd(trimmed, i, run);
      if (end >= 0) {
        cur += trimmed.slice(i, end);
        i = end;
      }
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
      i++;
    } else {
      cur += trimmed[i];
      i++;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/** Reports whether the character at s[i] is preceded by odd backslashes. */
function isEscapedAt(s: string, i: number): boolean {
  let escaped = false;
  for (let j = i - 1; j >= 0 && s[j] === "\\"; j--) escaped = !escaped;
  return escaped;
}

/** Maps separator cells (`---`, `:--`, `--:`, `:--:`) to alignments. */
function tableAlignments(cells: string[]): string[] {
  return cells.map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
}

function isAtxHeading(line: string): boolean {
  let i = 0;
  while (i < line.length && line[i] === "#") i++;
  return (
    i >= 1 && i <= 6 && i < line.length && (line[i] === " " || line[i] === "\t")
  );
}

// ── Inline Parser ───────────────────────────────────────────────────────────

const reWordChar = /^[\p{L}\p{N}\p{M}_]$/u;

function isWordCharCode(cp: number): boolean {
  if (cp === 95) return true; // "_"
  if (cp < 0x80) {
    return (
      (cp >= 48 && cp <= 57) ||
      (cp >= 65 && cp <= 90) ||
      (cp >= 97 && cp <= 122)
    );
  }
  return reWordChar.test(String.fromCodePoint(cp));
}

function isSpaceCode(cp: number): boolean {
  if (
    cp === 32 ||
    cp === 9 ||
    cp === 10 ||
    cp === 11 ||
    cp === 12 ||
    cp === 13
  ) {
    return true;
  }
  if (cp < 0x80) return false;
  return /\s/.test(String.fromCodePoint(cp));
}

/** Returns the code point ending at index `i` (exclusive). */
function prevCodePoint(s: string, i: number): number {
  if (i <= 0) return 0;
  const c = s.charCodeAt(i - 1);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) {
    const h = s.charCodeAt(i - 2);
    if (h >= 0xd800 && h <= 0xdbff) {
      return (h - 0xd800) * 0x400 + (c - 0xdc00) + 0x10000;
    }
  }
  return c;
}

/** Go's `unicode.IsPunct || unicode.IsSymbol` for the ASCII range. */
function isAsciiPunctOrSymbol(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 33 && c <= 47) ||
    (c >= 58 && c <= 64) ||
    (c >= 91 && c <= 96) ||
    (c >= 123 && c <= 126)
  );
}

class InlineParser {
  #text: string;
  pos = 0;

  constructor(text: string) {
    this.#text = text;
  }

  get text(): string {
    return this.#text;
  }

  parse(parent: Node): void {
    while (this.pos < this.#text.length) {
      const ch = this.#text[this.pos];
      switch (ch) {
        case "`":
          this.parseCodeSpan(parent);
          break;
        case "*":
          this.parseEmphasis(parent, "*");
          break;
        case "_":
          this.parseEmphasis(parent, "_");
          break;
        case "~":
          if (
            this.pos + 1 < this.#text.length &&
            this.#text[this.pos + 1] === "~"
          ) {
            this.parseStrikethrough(parent);
          } else {
            this.emitText(parent, "~");
          }
          break;
        case "[":
          this.parseLinkOrImage(parent);
          break;
        case "!":
          if (
            this.pos + 1 < this.#text.length &&
            this.#text[this.pos + 1] === "["
          ) {
            this.parseImage(parent);
          } else {
            this.emitText(parent, "!");
          }
          break;
        case "<":
          if (!this.tryParseBreak(parent) && !this.tryParseAutolink(parent)) {
            this.emitText(parent, "<");
          }
          break;
        case "\\":
          if (
            this.pos + 1 < this.#text.length &&
            this.#text[this.pos + 1] === "\n"
          ) {
            parent.append(createNode(NodeType.HardBreak));
            this.pos += 2;
          } else {
            if (
              this.pos + 1 < this.#text.length &&
              isAsciiPunctOrSymbol(this.#text[this.pos + 1])
            ) {
              this.pos++;
            }
            this.emitText(parent, this.#text[this.pos]);
          }
          break;
        case "\n":
          if (
            this.pos >= 2 &&
            this.#text[this.pos - 2] === " " &&
            this.#text[this.pos - 1] === " "
          ) {
            removeTrailingSpaces(parent);
            parent.append(createNode(NodeType.HardBreak));
            this.pos++;
          } else {
            parent.append(createNode(NodeType.SoftBreak));
            this.pos++;
          }
          break;
        default: {
          const start = this.pos;
          while (this.pos < this.#text.length) {
            const c = this.#text[this.pos];
            if (
              c === "`" ||
              c === "*" ||
              c === "_" ||
              c === "~" ||
              c === "[" ||
              c === "!" ||
              c === "<" ||
              c === "\\" ||
              c === "\n"
            ) {
              break;
            }
            this.pos++;
          }
          if (this.pos > start) {
            const node = createNode(NodeType.Text);
            node.text = this.#text.slice(start, this.pos);
            parent.append(node);
          }
        }
      }
    }
  }

  /** Parses `<br>`, `<br/>`, and `<br />` (case-insensitive) as a hard break. */
  private tryParseBreak(parent: Node): boolean {
    const remaining = this.#text.slice(this.pos);
    if (remaining.length < 4 || remaining.slice(0, 3).toLowerCase() !== "<br") {
      return false;
    }
    let end = 3;
    while (
      end < remaining.length &&
      (remaining[end] === " " || remaining[end] === "\t")
    ) {
      end++;
    }
    if (end < remaining.length && remaining[end] === "/") end++;
    if (end >= remaining.length || remaining[end] !== ">") return false;
    parent.append(createNode(NodeType.HardBreak));
    this.pos += end + 1;
    return true;
  }

  emitText(parent: Node, text: string): void {
    const node = createNode(NodeType.Text);
    node.text = text;
    parent.append(node);
    this.pos += text.length;
  }

  private parseCodeSpan(parent: Node): void {
    const start = this.pos;
    let backtickCount = 0;
    while (this.pos < this.#text.length && this.#text[this.pos] === "`") {
      backtickCount++;
      this.pos++;
    }
    while (this.pos < this.#text.length) {
      if (this.#text[this.pos] === "`") {
        let endCount = 0;
        let endPos = this.pos;
        while (endPos < this.#text.length && this.#text[endPos] === "`") {
          endCount++;
          endPos++;
        }
        if (endCount === backtickCount) {
          let code = this.#text.slice(start + backtickCount, this.pos);
          if (
            code.length > 0 &&
            code[0] === " " &&
            code[code.length - 1] === " " &&
            code.length > 2
          ) {
            code = code.slice(1, -1);
          }
          const node = createNode(NodeType.CodeSpan);
          node.text = code;
          parent.append(node);
          this.pos = endPos;
          return;
        }
        this.pos = endPos;
      } else {
        this.pos++;
      }
    }
    this.pos = start;
    this.emitText(parent, "`");
  }

  private parseEmphasis(parent: Node, delim: string): void {
    const start = this.pos;
    let count = 0;
    while (this.pos < this.#text.length && this.#text[this.pos] === delim) {
      count++;
      this.pos++;
    }
    if (count > 3) {
      this.pos = start + 1;
      const node = createNode(NodeType.Text);
      node.text = delim;
      parent.append(node);
      return;
    }
    const delimStr = delim.repeat(count);

    if (!canOpenEmphasis(this.#text, start, this.pos, delim)) {
      this.pos = start + count;
      const node = createNode(NodeType.Text);
      node.text = delimStr;
      parent.append(node);
      return;
    }

    const closer = findEmphasisCloser(this.#text, this.pos, delim, count);
    if (closer < 0) {
      this.pos = start + count;
      const node = createNode(NodeType.Text);
      node.text = delimStr;
      // Remember the valid opener so the streaming rewriter can close it
      // speculatively once more text arrives.
      node.openDelimiter = true;
      parent.append(node);
      return;
    }

    const innerText = this.#text.slice(this.pos, closer);
    if (innerText === "") {
      this.pos = start + count;
      const node = createNode(NodeType.Text);
      node.text = delimStr;
      parent.append(node);
      return;
    }

    if (count === 2) {
      const node = createNode(NodeType.Strong);
      parseInline(node, innerText);
      parent.append(node);
    } else if (count === 3) {
      // ***x*** is emphasis wrapping strong.
      const strong = createNode(NodeType.Strong);
      parseInline(strong, innerText);
      const em = createNode(NodeType.Emphasis);
      em.append(strong);
      parent.append(em);
    } else {
      const node = createNode(NodeType.Emphasis);
      parseInline(node, innerText);
      parent.append(node);
    }
    // Consume only the delimiters matched; an over-long closing run leaves
    // the remainder as literal text.
    this.pos = closer + count;
  }

  private parseStrikethrough(parent: Node): void {
    this.pos += 2;
    const idx = this.#text.slice(this.pos).indexOf("~~");
    if (idx < 0) {
      const node = createNode(NodeType.Text);
      node.text = "~~";
      parent.append(node);
      return;
    }
    const innerText = this.#text.slice(this.pos, this.pos + idx);
    const node = createNode(NodeType.Strikethrough);
    parseInline(node, innerText);
    parent.append(node);
    this.pos += idx + 2;
  }

  private parseLinkOrImage(parent: Node): void {
    const innerStart = this.pos + 1;
    const closeBracket = findClosingBracket(this.#text, this.pos);
    if (closeBracket < 0) {
      this.emitText(parent, "[");
      return;
    }
    if (
      closeBracket + 1 < this.#text.length &&
      this.#text[closeBracket + 1] === "("
    ) {
      const urlStart = closeBracket + 2;
      const rel = this.#text.slice(urlStart).indexOf(")");
      if (rel < 0) {
        this.emitText(parent, "[");
        return;
      }
      const urlEnd = urlStart + rel;
      let url = this.#text.slice(urlStart, urlEnd);
      let title = "";
      const spaceIdx = url.lastIndexOf(' "');
      if (spaceIdx >= 0 && url.endsWith('"')) {
        title = url.slice(spaceIdx + 2, url.length - 1);
        url = url.slice(0, spaceIdx);
      }
      const node = createNode(NodeType.Link);
      node.url = url;
      node.title = title;
      parseInline(node, this.#text.slice(innerStart, closeBracket));
      parent.append(node);
      this.pos = urlEnd + 1;
      return;
    }
    this.emitText(parent, "[");
  }

  private parseImage(parent: Node): void {
    const innerStart = this.pos + 2;
    let closeBracket = -1;
    let depth = 0;
    for (let i = innerStart; i < this.#text.length; i++) {
      if (this.#text[i] === "[") depth++;
      else if (this.#text[i] === "]") {
        if (depth === 0) {
          closeBracket = i;
          break;
        }
        depth--;
      }
    }
    if (closeBracket < 0) {
      this.emitText(parent, "!");
      return;
    }
    if (
      closeBracket + 1 < this.#text.length &&
      this.#text[closeBracket + 1] === "("
    ) {
      const urlStart = closeBracket + 2;
      const rel = this.#text.slice(urlStart).indexOf(")");
      if (rel < 0) {
        this.emitText(parent, "!");
        return;
      }
      const urlEnd = urlStart + rel;
      let url = this.#text.slice(urlStart, urlEnd);
      let title = "";
      const spaceIdx = url.lastIndexOf(' "');
      if (spaceIdx >= 0 && url.endsWith('"')) {
        title = url.slice(spaceIdx + 2, url.length - 1);
        url = url.slice(0, spaceIdx);
      }
      const node = createNode(NodeType.Image);
      node.url = url;
      node.title = title;
      const altNode = createNode(NodeType.Text);
      altNode.text = this.#text.slice(innerStart, closeBracket);
      node.append(altNode);
      parent.append(node);
      this.pos = urlEnd + 1;
      return;
    }
    this.emitText(parent, "!");
  }

  private tryParseAutolink(parent: Node): boolean {
    if (this.#text[this.pos] !== "<") return false;
    const rel = this.#text.slice(this.pos + 1).indexOf(">");
    if (rel < 0) return false;
    const end = this.pos + 1 + rel;
    const inner = this.#text.slice(this.pos + 1, end);
    if (isURL(inner) || isEmail(inner)) {
      const node = createNode(NodeType.Autolink);
      node.url = inner;
      node.text = inner;
      parent.append(node);
      this.pos = end + 1;
      return true;
    }
    return false;
  }
}

function parseInline(parent: Node, text: string): void {
  const ip = new InlineParser(text);
  ip.parse(parent);
}

/**
 * Simplified CommonMark flanking rules: the delimiter must be followed by
 * non-space, and `_` may not open emphasis inside a word (snake_case stays
 * literal).
 */
function canOpenEmphasis(
  s: string,
  start: number,
  after: number,
  delim: string,
): boolean {
  if (after >= s.length) return false;
  const next = s.codePointAt(after)!;
  if (isSpaceCode(next)) return false;
  if (delim === "_" && start > 0) {
    const prev = prevCodePoint(s, start);
    return !isWordCharCode(prev);
  }
  return true;
}

/** Returns the index of the closing delimiter run, or -1. */
function findEmphasisCloser(
  s: string,
  from: number,
  delim: string,
  count: number,
): number {
  let i = from;
  while (i < s.length) {
    if (s[i] !== delim || isEscapedAt(s, i)) {
      i++;
      continue;
    }
    const runStart = i;
    let run = 0;
    while (i < s.length && s[i] === delim) {
      run++;
      i++;
    }
    if (runStart === 0) continue;
    const prev = prevCodePoint(s, runStart);
    if (isSpaceCode(prev)) continue;
    if (delim === "_" && i < s.length && isWordCharCode(s.codePointAt(i)!)) {
      continue;
    }
    if (run >= count) return runStart;
  }
  return -1;
}

function findClosingBracket(text: string, openPos: number): number {
  let depth = 0;
  for (let i = openPos; i < text.length; i++) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isURL(s: string): boolean {
  return (
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("ftp://")
  );
}

function isEmail(s: string): boolean {
  const at = s.indexOf("@");
  return at > 0 && at < s.length - 1;
}

function removeTrailingSpaces(parent: Node): void {
  if (parent.children.length === 0) return;
  const last = parent.children[parent.children.length - 1];
  if (last.type === NodeType.Text) {
    last.text = last.text.replace(/ +$/g, "");
    if (last.text === "") parent.children.pop();
  }
}
