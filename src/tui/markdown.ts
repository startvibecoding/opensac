// Streaming Markdown block model for the Ink TUI.
//
// Wraps src/tsm: the active (streaming) block is rendered with the
// streaming-optimized parser option, and a completed block is re-rendered once
// with the full parser before it is committed to the terminal scrollback.

import { type Theme } from "../tsm/mod.ts";
import { gsmRender, renderWithStreamOption } from "../tsm/mod.ts";

/** Renders a completed Markdown block to ANSI text. */
export function renderMarkdown(
  src: string,
  width: number,
  theme?: Theme,
): string {
  return gsmRender(src, width, theme);
}

/** Renders a partially streamed Markdown block to ANSI text. */
export function renderStreamingMarkdown(
  src: string,
  width: number,
  theme?: Theme,
): string {
  return renderWithStreamOption(src, width, theme);
}
