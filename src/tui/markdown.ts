// Streaming Markdown block model for the Ink TUI.
//
// Wraps src/tsm: the active (streaming) block is rendered with the
// streaming-optimized parser option, and a completed block is re-rendered once
// with the full parser before it is committed to the terminal scrollback.

import { defaultTheme, type Theme } from "../tsm/mod.ts";
import { gsmRender, renderWithStreamOption } from "../tsm/mod.ts";

/**
 * Returns the theme used by the TUI Markdown projection.
 *
 * tsm's default theme mirrors GoStreamingMarkdown's `LineSpacing: 1`, which
 * inserts a blank row between every wrapped segment of a paragraph, heading,
 * list item, or block quote. In the transcript those segments are one logical
 * line, so wrapping must stay contiguous; block separation is already emitted
 * by the renderer itself.
 */
function tuiMarkdownTheme(theme?: Theme): Theme {
  const base = theme ?? defaultTheme();
  if (base.lineSpacing === 0) return base;
  return { ...base, lineSpacing: 0 };
}

/** Renders a completed Markdown block to ANSI text. */
export function renderMarkdown(
  src: string,
  width: number,
  theme?: Theme,
): string {
  return gsmRender(src, width, tuiMarkdownTheme(theme));
}

/** Renders a partially streamed Markdown block to ANSI text. */
export function renderStreamingMarkdown(
  src: string,
  width: number,
  theme?: Theme,
): string {
  return renderWithStreamOption(src, width, tuiMarkdownTheme(theme));
}
