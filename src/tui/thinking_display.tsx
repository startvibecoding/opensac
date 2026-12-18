// Compact thinking row for the live activity timeline: a one-line dim italic
// preview of the active/completed thinking block with elapsed timing.
//
// The fuller collapsible ThinkingBlock/StreamingThinking variants were
// superseded by the transcript's committed/streaming think rows (app.tsx
// renders store think rows) and removed — nothing else called them.

import React from "react";
import type { ReactElement } from "react";
import { Text } from "ink";
import { displayWidth, formatDuration, truncateDisplay } from "./formatters.ts";
import type { Translator } from "./i18n.ts";

/** Plain-text prefix shown before a thinking block (no emoji). */
const THINK_PREFIX = "~";

/** Streaming tick appended while the block is still open. */
const STREAMING_MARK = "|";

export interface CompactThinkingRowProps {
  content: string;
  isStreaming?: boolean;
  elapsedMs?: number;
  translator: Translator;
  width: number;
}

export function CompactThinkingRow({
  content,
  isStreaming = false,
  elapsedMs,
  translator,
  width,
}: CompactThinkingRowProps): ReactElement {
  const timeStr = elapsedMs ? ` (${formatDuration(elapsedMs)})` : "";
  const suffix = `${timeStr}${isStreaming ? ` ${STREAMING_MARK}` : ""}`;
  // A thinking preview is one line by contract: flatten newlines/tabs before
  // truncating so embedded line breaks cannot grow the live row.
  const flatContent = content.replace(/\s+/g, " ").trim();
  const separator = flatContent === "" ? "" : " — ";
  const prefix = `${THINK_PREFIX} ${translator.text("thinking.thinking")}${separator}`;
  // Budget from the actual localized prefix and elapsed suffix rather than a
  // fixed figure, and measure ambiguous-width punctuation conservatively:
  // CJK terminals render "—" (and quotes/ellipses) two cells wide, and a
  // preview that physically wraps makes Ink erase one line too few — the
  // live row then accumulates in scrollback on every repaint.
  const previewBudget = Math.max(
    width - displayWidth(prefix + suffix, true),
    0,
  );
  const preview = truncateDisplay(flatContent, previewBudget, true);

  return (
    <Text dimColor italic>
      {prefix}
      {preview}
      {suffix}
    </Text>
  );
}

/**
 * Collapses a committed transcript thinking row to one guaranteed-single-line
 * summary: the flattened preview plus a hidden-line count. The full reasoning
 * stays available in the scrollable Ctrl+O details modal.
 */
export function collapseThinkingRow(
  content: string,
  prefix: string,
  translator: Translator,
  width: number,
): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat === "") return truncateDisplay(prefix.trimEnd(), width, true);
  const hidden = Math.max(content.split("\n").length - 1, 0);
  const suffix =
    hidden > 0 ? ` (${translator.text("thinking.more_lines", hidden)})` : "";
  const budget = Math.max(width - displayWidth(prefix + suffix, true), 0);
  const preview = truncateDisplay(flat, budget, true);
  // Truncate once more against the full row so a very narrow terminal (where
  // prefix + suffix alone overflow) still cannot wrap and desynchronize Ink.
  return truncateDisplay(`${prefix}${preview}${suffix}`, width, true);
}
