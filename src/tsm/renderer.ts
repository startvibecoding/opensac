//
// Converts a Markdown AST into ANSI-styled terminal output. Zero external
// dependencies.

import { Node, NodeType } from "./node.ts";
import { defaultOption, parse as parseDoc } from "./parser.ts";
import { measureClusters } from "./width.ts";

// ── ANSI Escape Codes ───────────────────────────────────────────────────────

export const ansiReset = "\x1b[0m";
const ansiBold = "\x1b[1m";
const ansiDim = "\x1b[2m";
const ansiItalic = "\x1b[3m";
const ansiUnderline = "\x1b[4m";
const ansiStrike = "\x1b[9m";

const ansiFgBlack = "\x1b[30m";
const ansiFgRed = "\x1b[31m";
const ansiFgGreen = "\x1b[32m";
const ansiFgYellow = "\x1b[33m";
const ansiFgBlue = "\x1b[34m";
const ansiFgMagenta = "\x1b[35m";
const ansiFgCyan = "\x1b[36m";

const ansiFgBrightBlack = "\x1b[90m";
const ansiFgBrightRed = "\x1b[91m";
const ansiFgBrightGreen = "\x1b[92m";
const ansiFgBrightYellow = "\x1b[93m";
const ansiFgBrightBlue = "\x1b[94m";
const ansiFgBrightMagenta = "\x1b[95m";
const ansiFgBrightCyan = "\x1b[96m";
const ansiFgBrightWhite = "\x1b[97m";

// ── Theme ───────────────────────────────────────────────────────────────────

/** Defines ANSI styles for every Markdown element. */
export interface Theme {
  heading: string;
  heading1: string;
  heading2: string;
  heading3: string;
  heading4: string;
  heading5: string;
  heading6: string;
  blockQuote: string;
  blockQuoteBar: string;
  codeText: string;
  codeBg: string;
  codeLang: string;
  tableBorder: string;
  tableHeader: string;
  tableHeaderText: string;
  tableCell: string;
  horizontal: string;
  listBullet: string;
  listNumber: string;
  bold: string;
  italic: string;
  code: string;
  codeBgInline: string;
  link: string;
  linkURL: string;
  strike: string;
  taskChecked: string;
  taskUnchecked: string;
  /** Extra spaces between letters (mirrors kern). */
  letterSpacing: number;
  /** Blank lines between wrapped lines (mirrors lineSpacing). */
  lineSpacing: number;
}

/** Returns a dark-terminal-friendly theme. */
export function defaultTheme(): Theme {
  return {
    heading: ansiBold + ansiFgBrightCyan,
    heading1: ansiBold + ansiFgBrightCyan,
    heading2: ansiBold + ansiFgBrightBlue,
    heading3: ansiBold + ansiFgBrightMagenta,
    heading4: ansiBold + ansiFgBrightGreen,
    heading5: ansiBold + ansiFgYellow,
    heading6: ansiBold + ansiFgBrightRed,
    blockQuote: ansiItalic + ansiFgBrightBlack,
    blockQuoteBar: ansiFgBrightBlack,
    codeText: ansiFgBrightWhite,
    codeBg: "",
    codeLang: ansiFgBrightBlack + ansiDim,
    tableBorder: ansiFgBrightBlack,
    tableHeader: ansiBold + ansiFgBrightWhite,
    tableHeaderText: ansiBold + ansiFgBrightWhite,
    tableCell: "",
    horizontal: ansiFgBrightBlack,
    listBullet: ansiFgBrightYellow,
    listNumber: ansiFgBrightYellow,
    bold: ansiBold,
    italic: ansiItalic,
    code: ansiFgBrightRed,
    codeBgInline: "",
    link: ansiFgBrightBlue + ansiUnderline,
    linkURL: ansiFgBrightBlack + ansiDim,
    strike: ansiStrike,
    taskChecked: ansiFgGreen,
    taskUnchecked: ansiFgBrightBlack,
    letterSpacing: 0,
    lineSpacing: 1,
  };
}

/** Returns a light-terminal-friendly theme. */
export function lightTheme(): Theme {
  return {
    heading: ansiBold + ansiFgCyan,
    heading1: ansiBold + ansiFgCyan,
    heading2: ansiBold + ansiFgBlue,
    heading3: ansiBold + ansiFgMagenta,
    heading4: ansiBold + ansiFgGreen,
    heading5: ansiBold + ansiFgYellow,
    heading6: ansiBold + ansiFgRed,
    blockQuote: ansiItalic + ansiFgBlack,
    blockQuoteBar: ansiFgBlack,
    codeText: ansiFgBlack,
    codeBg: "",
    codeLang: ansiFgBlack + ansiDim,
    tableBorder: ansiFgBlack,
    tableHeader: ansiBold + ansiFgBlack,
    tableHeaderText: ansiBold + ansiFgBlack,
    tableCell: "",
    horizontal: ansiFgBlack,
    listBullet: ansiFgYellow,
    listNumber: ansiFgYellow,
    bold: ansiBold,
    italic: ansiItalic,
    code: ansiFgRed,
    codeBgInline: "",
    link: ansiFgBlue + ansiUnderline,
    linkURL: ansiFgBlack + ansiDim,
    strike: ansiStrike,
    taskChecked: ansiFgGreen,
    taskUnchecked: ansiFgBlack,
    letterSpacing: 0,
    lineSpacing: 1,
  };
}

/** Returns the default theme (auto-detection happens in the CLI layer). */
export function autoTheme(): Theme {
  return defaultTheme();
}

// ── ANSI helpers ────────────────────────────────────────────────────────────

interface AnsiSegment {
  text: string;
  visible: boolean;
}

/** Splits a string into visible runs and ANSI escape sequences. */
export function parseANSI(s: string): AnsiSegment[] {
  const segs: AnsiSegment[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      let j = i + 1;
      if (j < s.length && s[j] === "[") {
        j++;
        while (j < s.length) {
          const c = s[j];
          j++;
          if (/[a-zA-Z]/.test(c)) break;
        }
      } else {
        j = i + 1;
      }
      segs.push({ text: s.slice(i, j), visible: false });
      i = j;
    } else {
      let j = i + 1;
      while (j < s.length && s[j] !== "\x1b") j++;
      segs.push({ text: s.slice(i, j), visible: true });
      i = j;
    }
  }
  return segs;
}

/** Returns the terminal display width of a string, ignoring ANSI escapes. */
export function visualWidth(s: string): number {
  if (s === "") return 0;
  if (s.indexOf("\x1b") === -1) return plainWidth(s);
  let w = 0;
  for (const seg of parseANSI(s)) {
    if (seg.visible) w += plainWidth(seg.text);
  }
  return w;
}

/**
 * Cell width of escape-free text. Printable ASCII never combines and never
 * straddles a cell, so the common case is a length count; everything else is
 * measured per grapheme cluster.
 */
function plainWidth(text: string): number {
  let ascii = true;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      ascii = false;
      break;
    }
  }
  if (ascii) return text.length;
  let w = 0;
  for (const [, cw] of measureClusters(text)) w += cw;
  return w;
}

/** True when a cluster carries no cells but is not a newline or a space. */
function isBlankCluster(cluster: string): boolean {
  return cluster === " " || cluster === "\t";
}

/**
 * Re-applies `style` after every SGR reset inside already-rendered text.
 *
 * A block-level wrapper (quote body, table header cell) writes its style around
 * text a nested renderer already produced; that nested text ends its own inline
 * spans with a reset, which would otherwise drop the block style for the rest
 * of the line.
 */
function restyleAfterResets(text: string, style: string): string {
  if (style === "" || !text.includes(ansiReset)) return text;
  let out = "";
  let i = 0;
  for (;;) {
    const at = text.indexOf(ansiReset, i);
    if (at < 0) {
      out += text.slice(i);
      return out;
    }
    out += text.slice(i, at + ansiReset.length) + style;
    i = at + ansiReset.length;
  }
}

/**
 * Ends one output row: drops trailing spaces, and closes any style the row
 * still has open so it cannot bleed into the next row.
 *
 * The open state is derived from the row itself rather than from the wrapper's
 * running state, which has already consumed escapes belonging to the row after
 * this one. No newline is appended.
 */
function terminateLine(line: string): string {
  if (line.indexOf("\x1b") === -1) return line;
  let open = false;
  for (const seg of parseANSI(line)) {
    if (seg.visible) continue;
    if (seg.text === ansiReset) open = false;
    else if (/^\x1b\[[0-9;]*m$/.test(seg.text)) open = true;
  }
  if (!open) return line;
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") end--;
  return line.slice(0, end) + ansiReset + line.slice(end);
}

/** Removes all ANSI escape sequences from a string. */
export function stripANSI(s: string): string {
  let buf = "";
  let inEsc = false;
  for (const r of s) {
    if (r === "\x1b") {
      inEsc = true;
      continue;
    }
    if (inEsc) {
      if (/[a-zA-Z]/.test(r)) inEsc = false;
      continue;
    }
    buf += r;
  }
  return buf;
}

/**
 * Wraps ANSI-styled text at word boundaries. `lineSpacing` controls blank lines
 * between wrapped segments.
 *
 * Two invariants keep styled text aligned:
 * - A word wider than the available cells (a space-free CJK run, or one long
 *   bold/code span) is hard-split at cell boundaries. Without this the line
 *   overflows the render width and the terminal re-wraps it mid-style, which
 *   shifts every following row.
 * - A new line re-opens the style state as of the *start* of the word that was
 *   pushed onto it, not the state after the word's own escapes were consumed.
 *   Otherwise the first wrapped continuation loses the span's color/bold.
 */
export function wrapANSI(
  text: string,
  maxWidth: number,
  indent: string,
  lineSpacing: number,
): string {
  if (maxWidth <= 0) return text;
  const segs = parseANSI(text);
  if (segs.length === 0) return "";
  const indentW = visualWidth(indent);
  let availWidth = maxWidth - indentW;
  if (availWidth < 1) availWidth = 1;

  let out = "";
  let line = "";
  let col = 0;
  let activeStyles = "";
  let lineHasContent = false;

  const flushLine = (startStyles: string, extraLines = lineSpacing) => {
    // Close every row that still carries an open style. A row left styled
    // bleeds its colour into whatever Ink prints next — the next wrapped row,
    // the following transcript row, or the panel that opens later.
    out += terminateLine(line) + "\n";
    for (let i = 0; i < extraLines; i++) out += "\n";
    line = "";
    col = 0;
    lineHasContent = false;
    line += indent;
    if (startStyles !== "") line += startStyles;
  };

  let word = "";
  let wordCol = 0;
  // Style state when the pending word started. Escapes already collected into
  // `word` have advanced `activeStyles`, so a break before the word must
  // restore this snapshot instead.
  let wordStartStyles = "";

  const beginWord = () => {
    if (word === "") wordStartStyles = activeStyles;
  };

  const flushWord = () => {
    if (wordCol === 0) {
      // A word made only of escape sequences carries no cells; keep it in the
      // output so the style it opens is not lost inside the current line.
      if (word !== "") {
        line += word;
        word = "";
      }
      return;
    }
    if (wordCol > availWidth) {
      for (const chunk of splitStyledWord(word, availWidth, wordStartStyles)) {
        if (chunk.width === 0) {
          line += chunk.text;
          continue;
        }
        if (lineHasContent && col + chunk.width > availWidth) {
          flushLine(chunk.startStyles);
        }
        line += chunk.text;
        col += chunk.width;
        lineHasContent = true;
      }
    } else {
      if (lineHasContent && col + wordCol > availWidth) {
        flushLine(wordStartStyles);
      }
      line += word;
      col += wordCol;
      lineHasContent = true;
    }
    word = "";
    wordCol = 0;
  };

  for (const seg of segs) {
    if (!seg.visible) {
      beginWord();
      word += seg.text;
      if (seg.text === ansiReset) activeStyles = "";
      else activeStyles += seg.text;
      continue;
    }
    for (const [cluster, chW] of measureClusters(seg.text)) {
      if (cluster === "\n") {
        // A literal newline ends the row without extra line spacing, which is
        // what multi-line table cells and `<br>` rely on.
        flushWord();
        flushLine(activeStyles, 0);
      } else if (isBlankCluster(cluster)) {
        flushWord();
        // Tabs are normalized to a single space so width math matches output.
        if (col + 1 > availWidth && lineHasContent) {
          flushLine(activeStyles);
        } else {
          line += " ";
          col += 1;
          lineHasContent = true;
        }
      } else {
        beginWord();
        word += cluster;
        wordCol += chW;
      }
    }
  }
  flushWord();
  out += terminateLine(line);
  return out;
}

interface WordChunk {
  text: string;
  width: number;
  startStyles: string;
}

/**
 * Splits one overlong word into lines of at most `availWidth` visible cells.
 * Escape sequences stay attached to the chunk that carries the text they
 * first apply to, and each chunk records the style state at its start so the
 * wrapper can re-open it after a break.
 */
function splitStyledWord(
  word: string,
  availWidth: number,
  wordStartStyles: string,
): WordChunk[] {
  const chunks: WordChunk[] = [];
  let text = "";
  let width = 0;
  let styles = wordStartStyles;
  let chunkStyles = wordStartStyles;
  const push = () => {
    if (text === "") return;
    chunks.push({ text, width, startStyles: chunkStyles });
    text = "";
    width = 0;
    chunkStyles = styles;
  };
  for (const seg of parseANSI(word)) {
    if (!seg.visible) {
      text += seg.text;
      if (seg.text === ansiReset) styles = "";
      else styles += seg.text;
      continue;
    }
    for (const [cluster, chW] of measureClusters(seg.text)) {
      // A single wide cell can legitimately exceed availWidth (availWidth 1);
      // never split before the first cell, or the chunk loop makes no progress.
      if (width > 0 && width + chW > availWidth) push();
      text += cluster;
      width += chW;
    }
  }
  push();
  return chunks;
}

function hardWrapANSI(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || visualWidth(text) <= maxWidth) return [text];

  const lines: string[] = [];
  let line = "";
  let col = 0;
  let activeStyles = "";

  const flushLine = () => {
    lines.push(terminateLine(line));
    line = "";
    col = 0;
    if (activeStyles !== "") line += activeStyles;
  };

  for (const seg of parseANSI(text)) {
    if (!seg.visible) {
      line += seg.text;
      if (seg.text === ansiReset) activeStyles = "";
      else activeStyles += seg.text;
      continue;
    }
    for (const [cluster, chW] of measureClusters(seg.text)) {
      if (col > 0 && col + chW > maxWidth) flushLine();
      line += cluster;
      col += chW;
    }
  }
  if (line.length > 0 || lines.length === 0) {
    lines.push(terminateLine(line));
  }
  return lines;
}

/**
 * Replaces tabs with spaces up to the next tab stop, so code line widths match
 * what the terminal displays.
 */
function expandTabs(s: string, tabWidth: number): string {
  if (!s.includes("\t")) return s;
  let out = "";
  let col = 0;
  for (const [cluster, cw] of measureClusters(s)) {
    if (cluster === "\t") {
      const n = tabWidth - (col % tabWidth);
      out += " ".repeat(n);
      col += n;
      continue;
    }
    out += cluster;
    col += cw;
  }
  return out;
}

// ── Renderer ────────────────────────────────────────────────────────────────

/** Renders a Markdown AST to ANSI terminal output. */
export class Renderer {
  theme: Theme;
  width: number;
  #buf = "";
  #styleStack: string[] = [];

  constructor(theme: Theme | undefined, width: number) {
    this.theme = theme ?? defaultTheme();
    this.width = width <= 0 ? 80 : width;
  }

  /** Renders the entire document AST to an ANSI string. */
  render(doc: Node): string {
    this.#buf = "";
    this.#renderChildren(doc);
    return this.#buf;
  }

  #renderChildren(n: Node): void {
    for (const child of n.children) this.#renderNode(child);
  }

  #pushStyle(style: string): void {
    this.#styleStack.push(style);
    this.#buf += style;
  }

  #popStyle(): void {
    if (this.#styleStack.length > 0) this.#styleStack.pop();
    this.#buf += ansiReset;
    for (const s of this.#styleStack) this.#buf += s;
  }

  #renderNode(n: Node): void {
    switch (n.type) {
      case NodeType.Heading:
        this.#renderHeading(n);
        break;
      case NodeType.Paragraph:
        this.#renderParagraph(n);
        break;
      case NodeType.FencedCodeBlock:
        this.#renderFencedCodeBlock(n);
        break;
      case NodeType.IndentedCodeBlock:
        this.#renderCodeBox("", n.code.split("\n"));
        break;
      case NodeType.Blockquote:
        this.#renderBlockquote(n);
        break;
      case NodeType.ThematicBreak:
        this.#renderThematicBreak();
        break;
      case NodeType.UnorderedList:
        this.#renderList(n);
        break;
      case NodeType.ListItem:
        this.#renderListItem(n);
        break;
      case NodeType.Table:
        this.#renderTable(n);
        break;
      case NodeType.TableRow:
      case NodeType.TableCell:
        break;

      case NodeType.Text:
        this.#buf += n.text;
        break;
      case NodeType.Emphasis:
        this.#pushStyle(this.theme.italic);
        this.#renderInlineContent(n);
        this.#popStyle();
        break;
      case NodeType.Strong:
        this.#pushStyle(this.theme.bold);
        this.#renderInlineContent(n);
        this.#popStyle();
        break;
      case NodeType.CodeSpan:
        this.#pushStyle(this.theme.code);
        this.#buf += n.text;
        this.#popStyle();
        break;
      case NodeType.Link:
        this.#pushStyle(this.theme.link);
        this.#renderInlineContent(n);
        this.#popStyle();
        this.#buf += " ";
        // The URL runs inside the style stack too: a bare style followed by a
        // reset would drop every enclosing span (bold, quote, heading) for the
        // rest of the line.
        this.#pushStyle(this.theme.linkURL);
        this.#buf += "(" + n.url + ")";
        this.#popStyle();
        break;
      case NodeType.Image: {
        let alt = "";
        if (n.children.length > 0) alt = n.children[0].textContent();
        this.#pushStyle(this.theme.code);
        this.#buf += "🖼 " + alt;
        this.#popStyle();
        if (n.url !== "") {
          this.#buf += " ";
          this.#pushStyle(this.theme.linkURL);
          this.#buf += "(" + n.url + ")";
          this.#popStyle();
        }
        break;
      }
      case NodeType.Strikethrough:
        this.#pushStyle(this.theme.strike);
        this.#renderInlineContent(n);
        this.#popStyle();
        break;
      case NodeType.Autolink:
        this.#pushStyle(this.theme.link);
        this.#buf += n.url;
        this.#popStyle();
        break;
      case NodeType.SoftBreak:
        this.#buf += "\n";
        break;
      case NodeType.HardBreak:
      case NodeType.LineBreak:
        this.#buf += "\n";
        break;
      default:
        this.#renderChildren(n);
    }
  }

  #getHeadingStyle(level: number): string {
    switch (level) {
      case 1:
        return this.theme.heading1;
      case 2:
        return this.theme.heading2;
      case 3:
        return this.theme.heading3;
      case 4:
        return this.theme.heading4;
      case 5:
        return this.theme.heading5;
      case 6:
        return this.theme.heading6;
      default:
        return this.theme.heading;
    }
  }

  #renderHeading(n: Node): void {
    const prefix = "#".repeat(n.level) + " ";
    const oldBuf = this.#buf;
    this.#buf = "";
    // Pushed, not written raw: a nested inline span ends with a reset, which
    // would otherwise drop the heading style for the rest of the heading.
    this.#pushStyle(this.#getHeadingStyle(n.level));
    this.#buf += prefix;
    this.#renderInlineContent(n);
    this.#popStyle();
    const tmp = this.#buf;
    this.#buf = oldBuf;
    const wrapped = wrapANSI(tmp, this.width, "", this.theme.lineSpacing);
    this.#buf += wrapped;
    this.#buf += "\n\n";
  }

  #renderParagraph(n: Node): void {
    const oldBuf = this.#buf;
    this.#buf = "";
    this.#renderInlineContent(n);
    const tmp = this.#buf;
    this.#buf = oldBuf;
    const wrapped = wrapANSI(tmp, this.width, "", this.theme.lineSpacing);
    this.#buf += wrapped;
    this.#buf += "\n\n";
  }

  #renderFencedCodeBlock(n: Node): void {
    this.#renderCodeBox(n.language, n.code.split("\n"));
  }

  #renderCodeBox(lang: string, lines: string[]): void {
    let codeW = this.width;
    if (codeW < 20) codeW = 20;

    // Keep only horizontal separators; code blocks are intentionally not boxed.
    const drawSeparator = () => {
      this.#buf += this.theme.tableBorder;
      this.#buf += "─".repeat(codeW);
      this.#buf += ansiReset + "\n";
    };
    drawSeparator();

    const drawCodeLine = (line: string, style: string) => {
      this.#buf += style + line + ansiReset + "\n";
    };

    // Language label
    if (lang !== "") {
      for (const line of hardWrapANSI(lang, codeW)) {
        drawCodeLine(line, this.theme.codeLang);
      }
    }

    // Code lines
    for (const line of lines) {
      for (const wrapped of hardWrapANSI(expandTabs(line, 8), codeW)) {
        drawCodeLine(wrapped, this.theme.codeText);
      }
    }

    drawSeparator();
    this.#buf += "\n";
  }

  #renderBlockquote(n: Node): void {
    // Nested quotes render recursively, so each level adds exactly one bar;
    // QuoteLevel records the structural depth for AST consumers.
    const bar = "│ ";
    const barW = visualWidth(bar);

    const sub = new Renderer(this.theme, this.width - barW);
    sub.#renderChildren(n);
    const content = trimRight(sub.#buf, "\n");

    for (const line of content.split("\n")) {
      this.#buf += this.theme.blockQuoteBar + bar;
      // The quote body already carries the inner spans' resets, so the quote
      // style has to be re-applied after each of them.
      this.#buf +=
        this.theme.blockQuote +
        restyleAfterResets(line, this.theme.blockQuote) +
        ansiReset +
        "\n";
    }
    this.#buf += "\n";
  }

  #renderThematicBreak(): void {
    let w = this.width - 2;
    if (w < 1) w = 1;
    this.#buf += this.theme.horizontal + "─".repeat(w) + ansiReset + "\n\n";
  }

  #renderList(n: Node): void {
    for (const child of n.children) this.#renderListItem(child);
    this.#buf += "\n";
  }

  #renderListItem(n: Node): void {
    let depth = 0;
    let p = n.parent;
    while (p) {
      if (
        p.type === NodeType.UnorderedList ||
        p.type === NodeType.OrderedList
      ) {
        depth++;
      }
      p = p.parent;
    }
    const indent = "  ".repeat(Math.max(0, depth - 1));

    const isOrdered =
      n.parent !== undefined && n.parent.type === NodeType.OrderedList;
    let marker = "";
    if (isOrdered) {
      const startNum = n.parent ? n.parent.startNum : 1;
      let idx = n.indexInParent();
      if (idx < 0) idx = 0;
      marker = `${startNum + idx}. `;
    } else {
      marker = "• ";
    }

    // Continuation rows hang under the first character of the item text, so the
    // wrap width and the continuation indent both measure the prefix actually
    // emitted above — a task item prints a checkbox, not the bullet.
    let prefix = indent;
    if (n.isTaskItem) {
      if (n.checked) {
        prefix += this.theme.taskChecked + "☑ " + ansiReset;
      } else {
        prefix += this.theme.taskUnchecked + "☐ " + ansiReset;
      }
    } else if (isOrdered) {
      prefix += this.theme.listNumber + marker + ansiReset;
    } else {
      prefix += this.theme.listBullet + marker + ansiReset;
    }
    this.#buf += prefix;

    const prefixW = visualWidth(prefix);
    const contIndent = " ".repeat(prefixW);

    for (const child of n.children) {
      if (child.type === NodeType.Paragraph) {
        const oldBuf = this.#buf;
        this.#buf = "";
        this.#renderInlineContent(child);
        const tmp = this.#buf;
        this.#buf = oldBuf;

        const wrapped = wrapANSI(
          tmp,
          this.width - prefixW,
          "",
          this.theme.lineSpacing,
        );
        const lines = wrapped.split("\n");
        lines.forEach((line, i) => {
          if (i === 0) this.#buf += line;
          else this.#buf += "\n" + contIndent + line;
        });
      } else {
        this.#renderNode(child);
      }
    }
    this.#buf += "\n";
  }

  #renderTable(n: Node): void {
    if (n.children.length === 0) return;

    interface Row {
      cells: string[];
      isHeader: boolean;
    }
    const rows: Row[] = [];
    for (const child of n.children) {
      if (child.type === NodeType.TableRow) {
        const cells: string[] = [];
        for (const cell of child.children) {
          if (cell.type === NodeType.TableCell) {
            const sub = new Renderer(this.theme, this.width);
            sub.#renderInlineContent(cell);
            cells.push(sub.#buf);
          }
        }
        rows.push({ cells, isHeader: child.isTableHeader });
      }
    }

    if (rows.length === 0) return;

    let colCount = 0;
    for (const rw of rows) {
      if (rw.cells.length > colCount) colCount = rw.cells.length;
    }
    let colWidths = new Array<number>(colCount).fill(0);
    for (const rw of rows) {
      rw.cells.forEach((cell, i) => {
        if (i < colCount) {
          // A cell may span several lines (`<br>`), so the column width is the
          // widest single line, not the whole cell.
          for (const line of cell.split("\n")) {
            const w = visualWidth(line);
            if (w > colWidths[i]) colWidths[i] = w;
          }
        }
      });
    }
    for (let i = 0; i < colWidths.length; i++) {
      if (colWidths[i] < 3) colWidths[i] = 3;
    }
    colWidths = fitTableColumnWidths(colWidths, this.width);
    const aligns = n.align;

    const drawSep = (
      left: string,
      mid: string,
      right: string,
      fill: string,
    ) => {
      this.#buf += this.theme.tableBorder + left;
      colWidths.forEach((w, i) => {
        this.#buf += fill.repeat(w + 2);
        if (i < colCount - 1) this.#buf += mid;
      });
      this.#buf += right + ansiReset + "\n";
    };

    const drawRow = (cells: string[], isHeader: boolean) => {
      const wrappedCells: string[][] = [];
      let rowHeight = 1;
      for (let i = 0; i < colCount; i++) {
        const text = i < cells.length ? cells[i] : "";
        const wrapped = wrapTableCell(text, colWidths[i]);
        wrappedCells.push(wrapped);
        if (wrapped.length > rowHeight) rowHeight = wrapped.length;
      }

      for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
        this.#buf += this.theme.tableBorder + "│";
        for (let i = 0; i < colCount; i++) {
          const text =
            lineIdx < wrappedCells[i].length ? wrappedCells[i][lineIdx] : "";
          let pad = colWidths[i] - visualWidth(text);
          if (pad < 0) pad = 0;
          let leftPad = 0;
          let rightPad = pad;
          if (i < aligns.length) {
            switch (aligns[i]) {
              case "right":
                leftPad = pad;
                rightPad = 0;
                break;
              case "center":
                leftPad = Math.floor(pad / 2);
                rightPad = pad - leftPad;
                break;
            }
          }
          const padding = " ".repeat(leftPad) + text + " ".repeat(rightPad + 1);
          if (isHeader) {
            // The cell text already ends its own inline spans with a reset, so
            // the header style is re-applied after each of them.
            this.#buf +=
              this.theme.tableHeaderText +
              " " +
              restyleAfterResets(padding, this.theme.tableHeaderText) +
              ansiReset;
          } else {
            this.#buf += " " + padding + ansiReset;
          }
          this.#buf += this.theme.tableBorder + "│";
        }
        this.#buf += ansiReset + "\n";
      }
    };

    drawSep("┌", "┬", "┐", "─");
    let firstRow = true;
    for (const rw of rows) {
      drawRow(rw.cells, rw.isHeader);
      if (firstRow && rw.isHeader) {
        drawSep("├", "┼", "┤", "─");
        firstRow = false;
      }
    }
    drawSep("└", "┴", "┘", "─");
    this.#buf += "\n";
  }

  #renderInlineContent(n: Node): void {
    for (const child of n.children) this.#renderNode(child);
  }
}

/** Creates a Renderer with the given theme and terminal width. */
export function createRenderer(
  theme: Theme | undefined,
  width: number,
): Renderer {
  return new Renderer(theme, width);
}

function trimRight(s: string, cutset: string): string {
  let i = s.length;
  while (i > 0 && cutset.includes(s[i - 1])) i--;
  return s.slice(0, i);
}

function fitTableColumnWidths(
  desired: number[],
  maxTableWidth: number,
): number[] {
  const widths = [...desired];
  if (widths.length === 0 || maxTableWidth <= 0) return widths;

  const colCount = widths.length;
  const available = maxTableWidth - (3 * colCount + 1);
  let minWidth = 3;
  if (available < colCount * minWidth) minWidth = 1;
  if (available < colCount * minWidth) {
    return widths.map(() => 1);
  }

  let total = 0;
  for (let i = 0; i < widths.length; i++) {
    if (widths[i] < minWidth) widths[i] = minWidth;
    total += widths[i];
  }
  if (total <= available) return widths;

  for (let i = 0; i < widths.length; i++) widths[i] = minWidth;

  let remaining = available - colCount * minWidth;
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < widths.length; i++) {
      if (widths[i] >= desired[i]) continue;
      widths[i]++;
      remaining--;
      progressed = true;
      if (remaining === 0) break;
    }
    if (!progressed) break;
  }
  return widths;
}

function wrapTableCell(text: string, maxWidth: number): string[] {
  if (text === "") return [""];
  if (maxWidth <= 0) return [text];

  const wrapped = wrapANSI(text, maxWidth, "", 0);
  const lines: string[] = [];
  for (const line of wrapped.split("\n")) {
    if (visualWidth(line) <= maxWidth) {
      lines.push(line);
      continue;
    }
    lines.push(...hardWrapANSI(line, maxWidth));
  }
  if (lines.length === 0) return [""];
  return lines;
}

/** Parses and renders Markdown in one call. */
export function render(
  src: string,
  width: number,
  theme: Theme | undefined,
): string {
  const doc = parseDoc(src, defaultOption());
  const r = new Renderer(theme, width);
  return r.render(doc);
}
