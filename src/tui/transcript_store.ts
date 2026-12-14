// the transcript storage half of the App — the
// messages array, the assistant/think streaming slots, and the tool-result
// state machine (agent_events.go appendToolExecutionStart/appendToolResult/
// finalizeInterruptedTools, input.go streaming builders, and state.go's
// resetTranscriptState). Rendering stays in the Ink layer; this module owns
// indices, matching, dedup, and terminalization exactly as the Go App does.

import { type FileDiff } from "../tools/io_helpers.ts";
import { compactBashOutput } from "./formatters.ts";
import { Translator } from "./i18n.ts";
import { type TaskPlan } from "../tools/tool.ts";
import {
  TOOL_EXECUTION_INTERRUPTED,
  type ToolExecutionState,
} from "../agentruntime/events.ts";
import { MIN_TOOL_GROUP_SIZE } from "./tool_row_format.ts";

export type ToolResultStatus = "running" | "completed" | "interrupted";

/** Presentation kind of a plain message row (status rows render dim). An
 * "assistant" row carries raw Markdown source and renders through the same
 * Markdown projection as a live assistant turn. */
export type MessageKind =
  "status" | "error" | "warning" | "plain" | "assistant";

export interface ToolResultEntry {
  toolCallID: string;
  toolName: string;
  toolArgs?: Record<string, unknown>;
  status: ToolResultStatus;
  /** Short summary for the collapsed view. */
  summary: string;
  /** Full content for the expanded view. */
  fullContent: string;
  diff?: FileDiff;
  /** Structured task plan published with the result (plan tool). */
  plan?: TaskPlan;
  /** Stable presentation error from the tool execution. */
  toolError: string;
  executionState: ToolExecutionState | "";
  /** Index in messages where this tool row lives. */
  msgIndex: number;
  /**
   * Parallel-batch id (Go `toolResult.groupID`): rows sharing a non-zero id
   * render and commit as one tree block once the group is big enough; a lone
   * row keeps its id but renders on its own.
   */
  groupID: number;
}

/** Parameters of a tool result event the store matches against. */
export interface ToolResultEvent {
  toolCallID: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  toolDiff?: FileDiff;
  plan?: TaskPlan;
  toolError?: Error;
  toolExecutionState?: ToolExecutionState;
}

export interface TranscriptStoreOptions {
  translator: Translator;
  /** Summarizer override (tests); defaults to summarizeToolResult. */
  summarize?: (toolName: string, result: string, diff?: FileDiff) => string;
}

/**
 * Owns the transcript rows. messages[i] is the raw text of row i (the Ink
 * layer renders it); streaming rows may briefly hold "" placeholders.
 */
export class TranscriptStore {
  #translator: Translator;
  #summarize: (toolName: string, result: string, diff?: FileDiff) => string;

  messages: string[] = [];
  toolResults: ToolResultEntry[] = [];

  /** Presentation kind per plain message row (index → kind). */
  readonly messageKinds = new Map<number, MessageKind>();
  /**
   * Rows that belong to the full event view only (Go `hiddenEventIdx`): they
   * stay in the transcript so Ctrl+G can replay them, but the simple view
   * omits them from the managed view and from terminal scrollback.
   */
  readonly fullOnlyRows = new Set<number>();
  /**
   * Bumped on every transcript reset: a cleared transcript re-uses row
   * indices, so render layers key rows by generation as well.
   */
  generation = 0;

  /** The translator bound at construction (used by Ink row formatting). */
  get translator(): Translator {
    return this.#translator;
  }

  currentAssistantIdx = -1;
  currentThinkIdx = -1;

  #assistantRaw = new Map<number, string>();
  #assistantDirty = new Set<number>();
  #thinkRaw = new Map<number, string>();
  /** Monotonic id source for parallel tool-call groups (Go toolGroupSeq). */
  #toolGroupSeq = 0;
  /**
   * Monotonic content counter. Every transcript mutation bumps it, so render
   * layers (the Ctrl+O block cache, overlay-safe row building) can detect a
   * change in O(1) instead of re-deriving content.
   */
  #revision = 0;
  /**
   * Per-row change counters. The Ctrl+O modal keeps one block descriptor per
   * transcript row; comparing these numbers lets a streaming delta refresh
   * only the row that actually changed instead of rebuilding every block
   * descriptor in the conversation.
   */
  #rowRevisions: number[] = [];
  /** msgIndex → tool row, kept alongside `toolResults` for O(1) row lookup. */
  #rowsByMsgIndex = new Map<number, ToolResultEntry>();
  /** Derived group tables, rebuilt at most once per `#revision`. */
  #groupTablesRevision = -1;
  #groupMembers = new Map<number, ToolResultEntry[]>();

  /** Current content revision (bumped by every transcript mutation). */
  get revision(): number {
    return this.#revision;
  }

  #bump(): void {
    this.#revision++;
  }

  /** Marks one transcript row changed (in addition to bumping the revision). */
  #touchRow(index: number): void {
    if (index < 0) return;
    this.#rowRevisions[index] = (this.#rowRevisions[index] ?? 0) + 1;
  }

  /** Per-row change counter used by incremental panel caches. */
  rowRevision(index: number): number {
    return this.#rowRevisions[index] ?? 0;
  }

  constructor(options: TranscriptStoreOptions) {
    this.#translator = options.translator;
    this.#summarize =
      options.summarize ??
      ((toolName, result, diff) =>
        summarizeToolResult(toolName, result, diff, this.#translator));
  }

  /**
   * Appends a plain message row (Go addMessage) and returns its transcript
   * index. `fullOnly` marks a routine lifecycle row (Go addEventMessage).
   */
  addMessageRow(text: string, kind: MessageKind, fullOnly = false): number {
    const index = this.messages.length;
    this.messages.push(text);
    this.messageKinds.set(index, kind);
    if (fullOnly) this.fullOnlyRows.add(index);
    this.#touchRow(index);
    this.#bump();
    return index;
  }

  /** Whether the row renders only in the full event view. */
  isFullOnly(index: number): boolean {
    return this.fullOnlyRows.has(index);
  }

  // ── streaming slots ────────────────────────────────────────────────────────

  /**
   * Reserves the assistant display slot (Go EVENT_TURN_START handling) so later
   * tool output cannot shift the assistant index underneath us.
   */
  beginAssistantSlot(): void {
    this.currentAssistantIdx = this.messages.length;
    this.#assistantRaw.set(this.currentAssistantIdx, "");
    this.messages.push("");
    this.#touchRow(this.currentAssistantIdx);
    this.#bump();
  }

  /** Appends a text delta, opening a slot when none is active. */
  appendAssistantDelta(delta: string): void {
    if (
      this.currentAssistantIdx >= 0 &&
      this.currentAssistantIdx < this.messages.length
    ) {
      this.#appendAssistantDelta(this.currentAssistantIdx, delta);
    } else {
      this.currentAssistantIdx = this.messages.length;
      this.#assistantRaw.set(this.currentAssistantIdx, "");
      this.#appendAssistantDelta(this.currentAssistantIdx, delta);
      this.messages.push("");
    }
    this.#assistantDirty.add(this.currentAssistantIdx);
    this.#touchRow(this.currentAssistantIdx);
    this.#bump();
  }

  /**
   * Appends a think delta. When the active assistant slot is still an empty
   * placeholder it converts to the think slot (Go EVENT_THINK_DELTA handling).
   */
  appendThinkDelta(delta: string): void {
    if (
      this.currentThinkIdx >= 0 &&
      this.currentThinkIdx < this.messages.length
    ) {
      this.#appendThinkDelta(this.currentThinkIdx, delta);
      this.#touchRow(this.currentThinkIdx);
      this.#bump();
      return;
    }
    if (
      this.currentAssistantIdx >= 0 &&
      this.currentAssistantIdx === this.messages.length - 1 &&
      (this.#assistantRaw.get(this.currentAssistantIdx) ?? "") === ""
    ) {
      // Assistant slot untouched → reuse it for reasoning
      const reused = this.currentAssistantIdx;
      this.currentThinkIdx = reused;
      this.#assistantRaw.delete(reused);
      this.#assistantDirty.delete(reused);
      this.currentAssistantIdx = this.messages.length;
      this.#assistantRaw.set(this.currentAssistantIdx, "");
      this.#assistantDirty.add(this.currentAssistantIdx);
      this.messages.push("");
      this.#touchRow(this.currentAssistantIdx);
      this.#touchRow(reused);
    } else {
      this.currentThinkIdx = this.messages.length;
      this.messages.push("");
    }
    this.#thinkRaw.set(this.currentThinkIdx, "");
    this.#appendThinkDelta(this.currentThinkIdx, delta);
    this.#touchRow(this.currentThinkIdx);
    this.#bump();
  }

  /** Commits active streaming rows and clears the active indices. */
  commitActiveStream(): void {
    const hadActive =
      this.currentThinkIdx >= 0 || this.currentAssistantIdx >= 0;
    if (this.currentThinkIdx >= 0) {
      // finalizeThinkStream: builder content already mirrors thinkRaw here.
      this.#touchRow(this.currentThinkIdx);
      this.currentThinkIdx = -1;
    }
    if (this.currentAssistantIdx >= 0) {
      this.#assistantDirty.delete(this.currentAssistantIdx);
      this.#touchRow(this.currentAssistantIdx);
      this.currentAssistantIdx = -1;
    }
    // Go calls updateViewportContent here; the Ink layer derives that from
    // store state, so no callback is needed.
    if (hadActive) this.#bump();
  }

  /** Raw accumulated text of an assistant row. */
  assistantRaw(idx: number): string {
    return this.#assistantRaw.get(idx) ?? "";
  }

  /** Raw accumulated text of a think row. */
  thinkRaw(idx: number): string {
    return this.#thinkRaw.get(idx) ?? "";
  }

  isAssistantDirty(idx: number): boolean {
    return this.#assistantDirty.has(idx);
  }

  markAssistantRendered(idx: number): void {
    this.#assistantDirty.delete(idx);
  }

  #appendAssistantDelta(idx: number, delta: string): void {
    this.#assistantRaw.set(idx, (this.#assistantRaw.get(idx) ?? "") + delta);
  }

  #appendThinkDelta(idx: number, delta: string): void {
    this.#thinkRaw.set(idx, (this.#thinkRaw.get(idx) ?? "") + delta);
  }

  // ── tool rows ──────────────────────────────────────────────────────────────

  /** Opens a running tool row (Go appendToolExecutionStart). */
  appendToolExecutionStart(
    toolCallID: string,
    toolName: string,
    toolArgs?: Record<string, unknown>,
  ): void {
    if (toolName === "") return;
    if (
      this.hasToolEntry(toolCallID, "running") ||
      this.hasToolEntry(toolCallID, "completed")
    ) {
      return;
    }
    this.commitActiveStream();
    const msgIdx = this.messages.length;
    const row: ToolResultEntry = {
      toolCallID,
      toolName,
      toolArgs,
      status: "running",
      summary: "",
      fullContent: "",
      toolError: "",
      executionState: "",
      msgIndex: msgIdx,
      groupID: this.#assignToolGroup(),
    };
    this.toolResults.push(row);
    this.#rowsByMsgIndex.set(msgIdx, row);
    this.messages.push("");
    this.#touchRow(msgIdx);
    this.#bump();
  }

  /**
   * Group id for a tool call that is about to start (Go `assignToolGroup`):
   * a call that starts while its predecessor is still running joins that
   * sibling's group (parallel execution), otherwise it opens a new group. A
   * group only renders as a tree once it holds `MIN_TOOL_GROUP_SIZE` rows.
   */
  #assignToolGroup(): number {
    const last = this.toolResults[this.toolResults.length - 1];
    if (last !== undefined && last.status === "running") {
      if (last.groupID === 0) {
        last.groupID = ++this.#toolGroupSeq;
        // The predecessor just joined a group, so the derived tables are stale.
        this.#bump();
      }
      return last.groupID;
    }
    return ++this.#toolGroupSeq;
  }

  /** Derived per-group tables, rebuilt at most once per content revision. */
  #groupTables(): Map<number, ToolResultEntry[]> {
    if (this.#groupTablesRevision === this.#revision) return this.#groupMembers;
    const members = new Map<number, ToolResultEntry[]>();
    for (const row of this.toolResults) {
      if (row.groupID <= 0) continue;
      const list = members.get(row.groupID);
      if (list === undefined) members.set(row.groupID, [row]);
      else list.push(row);
    }
    this.#groupMembers = members;
    this.#groupTablesRevision = this.#revision;
    return members;
  }

  /** The tool row stored at transcript index `msgIndex`, when there is one. */
  toolRowAt(msgIndex: number): ToolResultEntry | undefined {
    return this.#rowsByMsgIndex.get(msgIndex);
  }

  /** Parallel-group id of the tool row at `msgIndex`, or 0 when there is none. */
  toolGroupIDAt(msgIndex: number): number {
    return this.#rowsByMsgIndex.get(msgIndex)?.groupID ?? 0;
  }

  /** Rows of a parallel group in message order (Go toolGroupMembers). */
  toolGroupMembers(groupID: number): ToolResultEntry[] {
    if (groupID <= 0) return [];
    return this.#groupTables().get(groupID) ?? [];
  }

  /** Whether a group holds enough parallel calls to render as a tree block. */
  isMultiToolGroup(groupID: number): boolean {
    if (groupID <= 0) return false;
    // A group can only render as a tree when it holds enough parallel calls,
    // so the count check never allocates a member list.
    return (
      (this.#groupTables().get(groupID)?.length ?? 0) >= MIN_TOOL_GROUP_SIZE
    );
  }

  /**
   * Terminalizes the matching running row or opens a completed row
   * (Go appendToolResult). Late stragglers after an interrupted row are
   * dropped so an aborted run cannot open a second row for the same call.
   */
  appendToolResult(event: ToolResultEvent): void {
    if (this.hasToolEntry(event.toolCallID, "completed")) return;

    let matchedArgs = event.toolArgs;
    let matchedName = event.toolName ?? "";
    for (let j = this.toolResults.length - 1; j >= 0; j--) {
      const row = this.toolResults[j];
      if (row.toolCallID !== event.toolCallID) continue;
      if (matchedArgs === undefined) matchedArgs = row.toolArgs;
      if (matchedName === "") matchedName = row.toolName;
      break;
    }

    for (let j = this.toolResults.length - 1; j >= 0; j--) {
      const row = this.toolResults[j];
      if (row.toolCallID !== event.toolCallID || row.status !== "running") {
        continue;
      }
      row.toolName = matchedName;
      row.toolArgs = matchedArgs;
      row.status =
        event.toolExecutionState === TOOL_EXECUTION_INTERRUPTED
          ? "interrupted"
          : "completed";
      row.fullContent = event.toolResult ?? "";
      row.diff = event.toolDiff;
      row.plan = event.plan;
      row.summary = this.#summarize(
        matchedName,
        event.toolResult ?? "",
        event.toolDiff,
      );
      row.toolError = event.toolError ? event.toolError.message : "";
      row.executionState = event.toolExecutionState ?? "";
      this.#touchRow(row.msgIndex);
      this.#bump();
      return;
    }

    if (this.hasToolEntry(event.toolCallID, "interrupted")) {
      return;
    }

    const msgIdx = this.messages.length;
    const row: ToolResultEntry = {
      toolCallID: event.toolCallID,
      toolName: matchedName,
      toolArgs: matchedArgs,
      status:
        event.toolExecutionState === TOOL_EXECUTION_INTERRUPTED
          ? "interrupted"
          : "completed",
      msgIndex: msgIdx,
      fullContent: event.toolResult ?? "",
      diff: event.toolDiff,
      plan: event.plan,
      summary: this.#summarize(
        matchedName,
        event.toolResult ?? "",
        event.toolDiff,
      ),
      toolError: event.toolError ? event.toolError.message : "",
      executionState: event.toolExecutionState ?? "",
      // A result that opens its own row never raced a sibling, so it stays
      // ungrouped (Go leaves groupID at zero for straggler rows).
      groupID: 0,
    };
    this.toolResults.push(row);
    this.#rowsByMsgIndex.set(msgIdx, row);
    this.messages.push("");
    this.#touchRow(msgIdx);
    this.#bump();
  }

  /**
   * Terminalizes tool rows still running when the run reached a terminal
   * outcome (Go finalizeInterruptedTools). Rows with results are untouched.
   */
  finalizeInterruptedTools(): void {
    let changed = false;
    for (const row of this.toolResults) {
      if (row.status !== "running") continue;
      row.status = "interrupted";
      row.executionState = "interrupted";
      this.#touchRow(row.msgIndex);
      changed = true;
    }
    if (changed) this.#bump();
  }

  hasToolEntry(toolCallID: string, status: ToolResultStatus): boolean {
    return this.toolResults.some(
      (r) => r.toolCallID === toolCallID && r.status === status,
    );
  }

  /** The transcript row index of a tool row. */
  msgIndexOf(toolCallID: string): number | undefined {
    return this.toolResults.find((r) => r.toolCallID === toolCallID)?.msgIndex;
  }

  // ── reset ──────────────────────────────────────────────────────────────────

  /** Clears conversation bookkeeping (Go resetTranscriptState). */
  resetTranscriptState(): void {
    this.messages = [];
    this.toolResults = [];
    this.messageKinds.clear();
    this.fullOnlyRows.clear();
    this.generation++;
    this.#toolGroupSeq = 0;
    this.currentAssistantIdx = -1;
    this.currentThinkIdx = -1;
    this.#assistantRaw.clear();
    this.#assistantDirty.clear();
    this.#thinkRaw.clear();
    this.#rowsByMsgIndex.clear();
    this.#rowRevisions = [];
    this.#bump();
  }
}

/** Per-tool collapsed summary (Go summarizeToolResult). */
export function summarizeToolResult(
  toolName: string,
  result: string,
  diff: FileDiff | undefined,
  tr: Translator,
): string {
  switch (toolName) {
    case "bash":
      return compactBashOutput(result);
    case "read": {
      const lines = result.split("\n");
      return tr.text("tool.result.lines", lines.length);
    }
    case "ls":
      return compactBashOutput(result);
    case "write": {
      const summary = diff ? summarizeFileDiff(diff) : "";
      if (summary) return summary;
      return summarizeWriteToolResult(result);
    }
    case "edit": {
      const summary = diff ? summarizeFileDiff(diff) : "";
      if (summary) return summary;
      return tr.text("tool.result.applied");
    }
    default:
      return truncatePlain50(result);
  }
}

function truncatePlain50(s: string): string {
  const runes = Array.from(s);
  if (runes.length <= 50) return s;
  return runes.slice(0, 47).join("") + "...";
}

/** Diff summary line (Go summarizeFileDiff). */
export function summarizeFileDiff(diff: FileDiff | undefined): string {
  if (!diff) return "";
  const suffix = diff.truncated ? " large" : "";
  return `+${diff.added} -${diff.deleted}${suffix} (-${formatLineRangesForDisplay(
    diff.deletedLines,
  )} +${formatLineRangesForDisplay(diff.addedLines)})`;
}

/** Compresses line lists into compact ranges (Go formatLineRangesForDisplay). */
export function formatLineRangesForDisplay(lines: number[]): string {
  if (lines.length === 0) return "none";
  const ranges: string[] = [];
  let start = lines[0];
  let prev = lines[0];
  for (const line of lines.slice(1)) {
    if (line === prev + 1) {
      prev = line;
      continue;
    }
    ranges.push(formatLineRangeForDisplay(start, prev));
    start = line;
    prev = line;
  }
  ranges.push(formatLineRangeForDisplay(start, prev));
  return ranges.join(",");
}

function formatLineRangeForDisplay(start: number, end: number): string {
  return start === end ? `${start}` : `${start}-${end}`;
}

/** Write-tool fallback summary (Go summarizeWriteToolResult). */
export function summarizeWriteToolResult(result: string): string {
  const lines = result.split("\n").filter((l) => l.trim() !== "");
  const first = lines[0]?.trim() ?? "";
  if (first === "") return "";
  return truncatePlain50(first);
}
