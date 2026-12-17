// Folding canonical events into transcript rows.
//
// This is the pure half of the conversation screen: it turns the ordered
// canonical event stream (from `run.events.replay` for history and from the
// live `run.event` notifications for the running turn) into the rows the screen
// renders. It holds no transport, no React, and no Core client, so it is
// testable without a browser and identical for history and live frames — which
// is what "renders the same as the TUI" means here: same input, same rows.
//
// Classification comes from `event-map.ts`, which in turn consumes `sdk/events`;
// no event number is written in this file.

import {
  EVENT_BUDGET_PRESSURE,
  EVENT_COMPACTION_END,
  EVENT_QUESTION_REQUEST,
  EVENT_RUN_FINISHED,
  EVENT_TEXT_DELTA,
  EVENT_THINK_DELTA,
  EVENT_TOOL_APPROVAL_REQUEST,
  EVENT_TOOL_APPROVAL_RESPONSE,
  EVENT_TOOL_EXECUTION_END,
  EVENT_TOOL_EXECUTION_START,
  EVENT_TOOL_EXECUTION_UPDATE,
  type CoreAgentEvent,
  type CoreRuntimeEventFrame,
} from "../../sdk/events/mod.ts";
import { displayNodeFor } from "./event-map.ts";
import { agentEventOf } from "../../sdk/events/mod.ts";

/** Who produced one transcript row. */
export type RowRole = "user" | "assistant" | "tool" | "system";

/** What one transcript row shows. */
export type RowKind =
  | "user_text"
  | "assistant_text"
  | "reasoning"
  | "tool_call"
  | "tool_result"
  | "approval_request"
  | "question_request"
  | "plan"
  | "retry"
  | "compaction"
  | "context_pressure"
  | "usage"
  | "terminal";

/** One decision a human still has to answer. */
export interface PendingDecision {
  /** The canonical decision identity (first-response-wins key). */
  requestId: string;
  kind: "approval" | "question";
  /** Tool name for an approval. */
  toolName?: string;
  /** Tool arguments for an approval. */
  toolArgs?: Record<string, unknown>;
  /** Question text for a question. */
  question?: string;
  /** Answer options for a question. */
  options?: string[];
  /** Extra explanation the Runtime attached to a question. */
  context?: string;
  /**
   * ISO instant the Runtime terminalizes this decision at, or undefined when
   * the Core grants no deadline. Present on the live path and on the restored
   * projection, so a countdown survives a reload.
   */
  expiresAt?: string;
  /** True when the decision was learned from a live reverse request. */
  live: boolean;
}

/** One rendered row of the conversation. */
export interface TranscriptRow {
  /** Stable identity for React keys. */
  id: string;
  role: RowRole;
  kind: RowKind;
  /** Visible text; appended to as deltas arrive. */
  text: string;
  /** Tool name for tool rows. */
  toolName?: string;
  /** Tool arguments for tool rows. */
  toolArgs?: Record<string, unknown>;
  /** True while the row is still receiving deltas. */
  streaming: boolean;
  /** True when the row reports a failure. */
  failed: boolean;
  /** Free-form detail the screen may render (usage numbers, retry reason). */
  detail?: Record<string, unknown>;
}

/** The fold state of one run's events. */
export interface Transcript {
  rows: TranscriptRow[];
  /** The run these rows belong to. */
  runId: string;
  /** True once a terminal frame arrived. */
  finished: boolean;
  /** Terminal status of the run, when it finished. */
  terminalStatus?: string;
  /** Last observed sequence number (replay cursors). */
  sequence: number;
  /**
   * Decisions of this run that are still waiting on a human.
   *
   * The fold keeps this set itself rather than letting the screen scan the rows:
   * a request whose response never arrived (a run still parked on it, or a
   * replayed history that ends mid-decision) is pending by construction, and a
   * response event removes it. That is what makes an interception dialog
   * recoverable after a reload.
   */
  pending: PendingDecision[];
}

/** Creates an empty transcript for one run. */
export function emptyTranscript(runId: string): Transcript {
  return { rows: [], runId, finished: false, sequence: 0, pending: [] };
}

/**
 * Folds one canonical frame into a transcript, returning a new value.
 *
 * Frames are applied in `sequence` order. A frame for a different run, a
 * duplicate sequence, or an unknown event type is ignored rather than fatal, so
 * a newer Core cannot break an older front end.
 */
export function foldFrame(
  transcript: Transcript,
  frame: CoreRuntimeEventFrame,
): Transcript {
  if (frame.runId !== transcript.runId) return transcript;
  if (frame.sequence <= transcript.sequence) return transcript;
  // Rows are copied structurally: the screen holds immutable snapshots, so a
  // fold must never mutate a row an earlier snapshot still references.
  const next: Transcript = {
    ...transcript,
    rows: transcript.rows.map((row) => ({ ...row })),
    pending: transcript.pending.map((decision) => ({ ...decision })),
    sequence: frame.sequence,
  };
  if (frame.eventType === "run_finished") {
    next.finished = true;
    next.terminalStatus = String(frame.payload["status"] ?? "");
    const error = frame.payload["error"];
    const errorMessage = errorText(error);
    next.rows.push({
      id: `terminal-${frame.sequence}`,
      role: "system",
      kind: "terminal",
      text:
        next.terminalStatus === ""
          ? errorMessage === ""
            ? "run finished"
            : errorMessage
          : next.terminalStatus,
      streaming: false,
      failed: terminalFailed(next.terminalStatus, error),
    });
    return next;
  }
  const event = agentEventOf(frame);
  if (event === undefined) return next;
  applyAgentEvent(next, event, frame.sequence);
  if (event.type === EVENT_RUN_FINISHED && !next.finished) {
    applyTerminal(next, event, frame.sequence);
  }
  return next;
}

/** Applies one canonical Agent event to the working transcript copy. */
function applyAgentEvent(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const node = displayNodeFor(event.type);
  switch (node.kind) {
    case "assistant_text":
      appendText(transcript, "assistant", "assistant_text", event, sequence);
      return;
    case "reasoning":
      appendText(transcript, "assistant", "reasoning", event, sequence);
      return;
    case "tool_call":
      applyToolEvent(transcript, event, sequence);
      return;
    case "tool_result":
      applyToolResult(transcript, event, sequence);
      return;
    case "approval_request":
      applyDecisionEvent(transcript, event, sequence);
      return;
    case "question_request":
      applyDecisionEvent(transcript, event, sequence);
      return;
    case "plan":
      transcript.rows.push({
        id: `plan-${sequence}`,
        role: "assistant",
        kind: "plan",
        text: planText(event),
        streaming: false,
        failed: false,
      });
      return;
    case "retry":
      transcript.rows.push({
        id: `retry-${sequence}`,
        role: "system",
        kind: "retry",
        text:
          stringValue(event.statusMessage) ||
          stringValue(event.retryReason) ||
          errorText(event.error) ||
          "retrying",
        streaming: false,
        failed: false,
        detail: {
          attempt: numberValue(event.retryAttempt, 1),
          ...(event.retryMaxAttempts === undefined
            ? {}
            : { maxAttempts: numberValue(event.retryMaxAttempts, 0) }),
          ...(event.retryAfterMs === undefined
            ? {}
            : { afterMs: numberValue(event.retryAfterMs, 0) }),
          ...(stringValue(event.retryReason) === ""
            ? {}
            : { reason: stringValue(event.retryReason) }),
        },
      });
      return;
    case "compaction":
      applyCompactionEvent(transcript, event, sequence);
      return;
    case "context_pressure":
      applyPressureEvent(transcript, event, sequence);
      return;
    case "usage": {
      const usage = recordValue(event.usage);
      transcript.rows.push({
        id: `usage-${sequence}`,
        role: "system",
        kind: "usage",
        text: "",
        streaming: false,
        failed: false,
        detail: {
          input: numberValue(usage?.["inputTokens"] ?? event.inputTokens, 0),
          output: numberValue(usage?.["outputTokens"] ?? event.outputTokens, 0),
        },
      });
      return;
    }
    case "terminal":
      // The terminal Agent event can arrive inside an `agent_event` frame as
      // well as through a `run_finished` frame; both end the run.
      applyTerminal(transcript, event, sequence);
      return;
    default:
      // Ignored classifications advance internal state only.
      return;
  }
}

/**
 * Folds one decision lifecycle event.
 *
 * A request adds a pending decision (and its row); a response removes it. The
 * pairing is by canonical decision id, so a replayed history that contains only
 * the request — because the run is still parked on it — restores the dialog, and
 * one that contains both restores nothing. A request for a decision that is
 * already pending is ignored, which is what a live reverse request followed by
 * the same event looks like.
 */
function applyDecisionEvent(
  transcript: Transcript,
  event: CoreAgentEvent,
  _sequence: number,
): void {
  const approval =
    event.type === EVENT_TOOL_APPROVAL_REQUEST ||
    event.type === EVENT_TOOL_APPROVAL_RESPONSE;
  // The canonical identity is the same field on a request and on its response,
  // so the pairing never depends on which of the two arrived.
  const requestId = approval
    ? String(event.approvalId ?? "")
    : String(event.questionId ?? "");
  if (requestId === "") return;
  const known = transcript.pending.some(
    (decision) => decision.requestId === requestId,
  );
  if (
    event.type === EVENT_TOOL_APPROVAL_REQUEST ||
    event.type === EVENT_QUESTION_REQUEST
  ) {
    if (known) return;
    const decision: PendingDecision = approval
      ? {
          requestId,
          kind: "approval",
          toolName: String(event.approvalTool ?? ""),
          toolArgs: asArgs(event.approvalArgs),
          live: false,
        }
      : {
          requestId,
          kind: "question",
          question: String(event.questionText ?? ""),
          options: asOptions(event.questionOptions),
          context: String(event.questionContext ?? ""),
          live: false,
        };
    transcript.pending.push(decision);
    transcript.rows.push({
      id: `decision-${requestId}`,
      role: "system",
      kind: approval ? "approval_request" : "question_request",
      text: decisionText(decision),
      streaming: false,
      failed: false,
      detail: { requestId, kind: decision.kind },
    });
    return;
  }
  // A response resolves the decision; an unknown id is ignored.
  transcript.pending = transcript.pending.filter(
    (decision) => decision.requestId !== requestId,
  );
  const row = transcript.rows.find(
    (entry) => entry.id === `decision-${requestId}`,
  );
  if (row !== undefined) {
    row.streaming = false;
    row.detail = { ...(row.detail ?? {}), resolved: true };
  }
}

/** The one-line summary of a pending decision. */
function decisionText(decision: PendingDecision): string {
  if (decision.kind === "approval") {
    return `approval required: ${decision.toolName ?? "tool"}`;
  }
  return decision.question ?? "";
}

/** Projects a question's options as strings, dropping anything else. */
function asOptions(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options = value.filter(
    (entry): entry is string => typeof entry === "string",
  );
  return options.length > 0 ? options : undefined;
}

/**
 * Adds one decision learned from a live reverse request.
 *
 * The live path and the replay path must produce the same pending set, so this
 * only appends when the decision is not already there — which is exactly what a
 * browser that received the request over the socket and then replayed the run's
 * history looks like.
 */
export function withLiveDecision(
  transcript: Transcript,
  decision: PendingDecision,
): Transcript {
  if (
    transcript.pending.some((entry) => entry.requestId === decision.requestId)
  ) {
    return transcript;
  }
  if (
    transcript.rows.some((row) => row.id === `decision-${decision.requestId}`)
  ) {
    return transcript;
  }
  return {
    ...transcript,
    rows: [
      ...transcript.rows,
      {
        id: `decision-${decision.requestId}`,
        role: "system",
        kind:
          decision.kind === "approval"
            ? "approval_request"
            : "question_request",
        text: decisionText(decision),
        streaming: false,
        failed: false,
        detail: {
          requestId: decision.requestId,
          kind: decision.kind,
          // The folded row keeps the deadline too, so the pending fold shows
          // the same countdown as the dialog that answers it.
          ...(decision.expiresAt === undefined
            ? {}
            : { expiresAt: decision.expiresAt }),
        },
      },
    ],
    pending: [...transcript.pending, { ...decision, live: true }],
  };
}

/** Drops one decision from the pending set after it was answered. */
export function withoutDecision(
  transcript: Transcript,
  requestId: string,
): Transcript {
  if (
    !transcript.pending.some((decision) => decision.requestId === requestId)
  ) {
    return transcript;
  }
  return {
    ...transcript,
    pending: transcript.pending.filter(
      (decision) => decision.requestId !== requestId,
    ),
    rows: transcript.rows.map((row) =>
      row.id === `decision-${requestId}`
        ? {
            ...row,
            streaming: false,
            detail: { ...(row.detail ?? {}), resolved: true },
          }
        : row,
    ),
  };
}

/** Replaces the pending set with the Runtime's authoritative projection. */
export function withPendingDecisions(
  transcript: Transcript,
  decisions: readonly PendingDecision[],
): Transcript {
  const pending = decisions.map((decision) => ({ ...decision }));
  const byId = new Map(
    pending.map((decision) => [decision.requestId, decision]),
  );
  const rows = transcript.rows.map((row) => {
    if (row.kind !== "approval_request" && row.kind !== "question_request") {
      return row;
    }
    const requestId = String(row.detail?.["requestId"] ?? "");
    if (requestId === "") return row;
    const pendingDecision = byId.get(requestId);
    if (pendingDecision === undefined) {
      return {
        ...row,
        streaming: false,
        detail: { ...(row.detail ?? {}), resolved: true },
      };
    }
    return {
      ...row,
      streaming: false,
      detail: {
        ...(row.detail ?? {}),
        resolved: false,
        ...(pendingDecision.expiresAt === undefined
          ? {}
          : { expiresAt: pendingDecision.expiresAt }),
      },
    };
  });
  for (const decision of pending) {
    if (rows.some((row) => row.id === `decision-${decision.requestId}`)) {
      continue;
    }
    rows.push({
      id: `decision-${decision.requestId}`,
      role: "system",
      kind:
        decision.kind === "approval" ? "approval_request" : "question_request",
      text: decisionText(decision),
      streaming: false,
      failed: false,
      detail: {
        requestId: decision.requestId,
        kind: decision.kind,
        ...(decision.expiresAt === undefined
          ? {}
          : { expiresAt: decision.expiresAt }),
      },
    });
  }
  return { ...transcript, rows, pending };
}

/** Restores a pending decision after an optimistic drop failed to deliver. */
export function restorePendingDecision(
  transcript: Transcript,
  decision: PendingDecision,
): Transcript {
  const exists = transcript.pending.some(
    (entry) => entry.requestId === decision.requestId,
  );
  return {
    ...transcript,
    pending: exists ? transcript.pending : [...transcript.pending, decision],
    rows: transcript.rows.map((row) =>
      row.id === `decision-${decision.requestId}`
        ? {
            ...row,
            streaming: false,
            detail: { ...(row.detail ?? {}), resolved: false },
          }
        : row,
    ),
  };
}

/** Appends a text delta to the last streaming row of that kind, or starts one. */
function appendText(
  transcript: Transcript,
  role: RowRole,
  kind: RowKind,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const delta =
    kind === "reasoning"
      ? String(event.thinkDelta ?? "")
      : String(event.textDelta ?? "");
  if (delta === "") return;
  const last = transcript.rows[transcript.rows.length - 1];
  if (last !== undefined && last.kind === kind && last.streaming) {
    last.text += delta;
    return;
  }
  transcript.rows.push({
    id: `${kind}-${sequence}`,
    role,
    kind,
    text: delta,
    streaming: true,
    failed: false,
  });
}

/** Applies a tool lifecycle event, creating or updating the tool row. */
function applyToolEvent(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const call = recordValue(event.toolCall);
  const toolName = stringValue(event.toolName) || stringValue(call?.["name"]);
  const callId = stringValue(event.toolCallId) || stringValue(call?.["id"]);
  const key = callId === "" ? `tool-${sequence}` : `tool-${callId}`;
  let row = transcript.rows.find((entry) => entry.id === key);
  if (row === undefined) {
    row = {
      id: key,
      role: "tool",
      kind: "tool_call",
      text: "",
      toolName,
      toolArgs: asArgs(event.toolArgs),
      streaming: event.type !== EVENT_TOOL_EXECUTION_END,
      failed: false,
    };
    transcript.rows.push(row);
  }
  if (toolName !== "") row.toolName = toolName;
  if (event.toolArgs !== undefined) {
    row.toolArgs = asArgs(event.toolArgs);
  }
  if (
    event.type === EVENT_TOOL_EXECUTION_START ||
    event.type === EVENT_TOOL_EXECUTION_UPDATE
  ) {
    row.streaming = true;
    return;
  }
  if (event.type === EVENT_TOOL_EXECUTION_END) {
    row.streaming = false;
    row.failed = toolExecutionFailed(event);
    if (typeof event.toolResult === "string") {
      row.text = event.toolResult;
    }
    row.detail = mergeToolDetail(row.detail, event);
  }
}

/** Applies a tool result to its tool row. */
function applyToolResult(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const callId = stringValue(event.toolCallId);
  const key = callId === "" ? "" : `tool-${callId}`;
  const existing =
    key === "" ? undefined : transcript.rows.find((row) => row.id === key);
  const text = String(event.toolResult ?? "");
  const failed = toolExecutionFailed(event);
  if (existing === undefined) {
    transcript.rows.push({
      id: `tool-result-${sequence}`,
      role: "tool",
      kind: "tool_result",
      text,
      toolName:
        stringValue(event.toolName) ||
        stringValue(recordValue(event.toolCall)?.["name"]),
      streaming: false,
      failed,
      detail: mergeToolDetail(undefined, event),
    });
    return;
  }
  existing.text = text;
  existing.streaming = false;
  if (failed) existing.failed = true;
  existing.detail = mergeToolDetail(existing.detail, event);
}

/** Keeps structured tool metadata (diffs/images) for the rich card renderers. */
function mergeToolDetail(
  current: Record<string, unknown> | undefined,
  event: CoreAgentEvent,
): Record<string, unknown> | undefined {
  if (event.toolDiff === undefined && event.toolImages === undefined) {
    return current;
  }
  const next: Record<string, unknown> = { ...(current ?? {}) };
  if (event.toolDiff !== undefined) next["diff"] = event.toolDiff;
  if (event.toolImages !== undefined) next["images"] = event.toolImages;
  return next;
}

/** Applies a terminal Agent event to the working transcript copy. */
function applyTerminal(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const status = String(event.status ?? "");
  const errorMessage = errorText(event.error);
  transcript.finished = true;
  transcript.terminalStatus = status;
  transcript.rows.push({
    id: `terminal-${sequence}`,
    role: "system",
    kind: "terminal",
    text:
      status === ""
        ? errorMessage === ""
          ? "run finished"
          : errorMessage
        : status,
    streaming: false,
    failed: terminalFailed(status, event.error),
  });
}

/** Folds a compaction start/end pair into one status row. */
function applyCompactionEvent(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  if (event.type !== EVENT_COMPACTION_END) {
    transcript.rows.push({
      id: `compaction-${sequence}`,
      role: "system",
      kind: "compaction",
      text: "Context compaction started",
      streaming: true,
      failed: false,
      detail: { phase: "start" },
    });
    return;
  }
  const stopReason = stringValue(event.stopReason);
  const message =
    stringValue(event.statusMessage) ||
    errorText(event.error) ||
    (stopReason === "canceled" || stopReason === "cancelled"
      ? "Context compaction canceled"
      : "Context compacted");
  const failed = event.error !== undefined;
  const detail: Record<string, unknown> = {
    phase: "end",
    ...(stopReason === "" ? {} : { stopReason }),
  };
  for (let index = transcript.rows.length - 1; index >= 0; index--) {
    const row = transcript.rows[index]!;
    if (row.kind !== "compaction") continue;
    row.text = message;
    row.streaming = false;
    row.failed = failed;
    row.detail = { ...(row.detail ?? {}), ...detail };
    return;
  }
  transcript.rows.push({
    id: `compaction-${sequence}`,
    role: "system",
    kind: "compaction",
    text: message,
    streaming: false,
    failed,
    detail,
  });
}

/** Folds a context or iteration-budget pressure warning. */
function applyPressureEvent(
  transcript: Transcript,
  event: CoreAgentEvent,
  sequence: number,
): void {
  const contextUsage = recordValue(event.contextUsage);
  const used = numberValue(
    contextUsage?.["totalTokens"] ?? event.contextUsed,
    0,
  );
  const window = numberValue(
    contextUsage?.["contextWindow"] ?? event.contextWindow,
    0,
  );
  const budget = event.type === EVENT_BUDGET_PRESSURE;
  const percent = numberValue(event.pressurePercent, 0);
  const message = stringValue(event.pressureMessage);
  transcript.rows.push({
    id: `pressure-${sequence}`,
    role: "system",
    kind: "context_pressure",
    text: message,
    streaming: false,
    failed: false,
    detail: {
      type: budget ? "budget" : "context",
      used,
      window,
      percent,
      ...(message === "" ? {} : { message }),
    },
  });
}

/** Renders a plan event as readable text. */
function planText(event: CoreAgentEvent): string {
  const plan = event.plan as
    | { title?: string; steps?: Array<{ title?: string; status?: string }> }
    | undefined;
  if (plan === undefined) return "";
  const steps = (plan.steps ?? [])
    .map((step) => `- [${step.status ?? "pending"}] ${step.title ?? ""}`)
    .join("\n");
  return [plan.title ?? "", steps].filter((part) => part !== "").join("\n");
}

function asArgs(value: unknown): Record<string, unknown> | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Reads an Error that survived JSON serialization (tagged by the Core). */
function errorText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  const record = recordValue(value);
  if (record === undefined) return String(value);
  const tagged = recordValue(record["__errorValue"]);
  if (tagged !== undefined) {
    return stringValue(tagged["message"]) || stringValue(tagged["name"]);
  }
  return stringValue(record["message"]) || stringValue(record["error"]);
}

/** Tool execution states that mean the tool row failed. */
function toolExecutionFailed(event: CoreAgentEvent): boolean {
  if (event.toolError !== undefined) return true;
  const state = stringValue(event.toolExecutionState);
  if (state === "") return false;
  return state !== "completed" && state !== "reused";
}

/** Terminal statuses that must be shown as failures. */
function terminalFailed(status: string, error: unknown): boolean {
  if (error !== undefined && error !== null) return true;
  if (status === "" || status === "success" || status === "completed") {
    return false;
  }
  return true;
}

/** Folds a whole replayed frame list into a fresh transcript. */
export function foldFrames(
  runId: string,
  frames: readonly CoreRuntimeEventFrame[],
): Transcript {
  let transcript = emptyTranscript(runId);
  for (const frame of frames) transcript = foldFrame(transcript, frame);
  // Replayed history is never streaming: those deltas already happened.
  for (const row of transcript.rows) row.streaming = false;
  return transcript;
}

/** Appends one user turn to a transcript (the screen's own echo). */
export function withUserTurn(
  transcript: Transcript,
  text: string,
  id: string,
): Transcript {
  return {
    ...transcript,
    rows: [
      ...transcript.rows,
      {
        id,
        role: "user",
        kind: "user_text",
        text,
        streaming: false,
        failed: false,
      },
    ],
  };
}

/** One turn of a session's durable conversation, as the Core projects it. */
export interface DurableTurn {
  role: "user" | "assistant";
  text: string;
}

/**
 * Starts one new turn on top of an existing transcript.
 *
 * A resumed session already holds rows: its durable conversation. Starting a
 * turn must keep them and only reset the run-scoped state (identity, cursor,
 * pending decisions), because those belong to the new run — the alternative,
 * folding a new turn into an empty transcript, would erase the history the user
 * just reopened.
 */
export function beginTurn(
  transcript: Transcript,
  runId: string,
  text: string,
  userId: string,
): Transcript {
  return {
    rows: [
      ...transcript.rows,
      {
        id: userId,
        role: "user",
        kind: "user_text",
        text,
        streaming: false,
        failed: false,
      },
    ],
    runId,
    finished: false,
    terminalStatus: undefined,
    sequence: 0,
    pending: [],
  };
}

/**
 * Re-keys one just-started turn onto the run id the Core accepted.
 *
 * The store shows a placeholder identity while the prompt is in flight (so the
 * user's turn is on screen immediately); the Core owns the real run id, and the
 * turn's row identity follows it. Nothing else changes: the rows already folded
 * — including a resumed session's history — stay exactly where they are.
 */
export function rekeyTurn(transcript: Transcript, runId: string): Transcript {
  return {
    ...transcript,
    runId,
    finished: false,
    terminalStatus: undefined,
    sequence: 0,
    pending: [],
    rows: transcript.rows.map((row) =>
      row.id === `user-${transcript.runId}`
        ? { ...row, id: `user-${runId}` }
        : row,
    ),
  };
}

/**
 * Folds one session's durable conversation into a transcript.
 *
 * A resumed session has no live run to replay: its history is the persisted
 * branch (`session.transcript`), which carries turns rather than events. Folding
 * it through the same row model is what keeps a resumed session rendering with
 * the same rows a live one does — the alternative, a second renderer for
 * history, is exactly the fork the proposal forbids (§12.2 point 3).
 *
 * Turns are appended in order; an empty turn (one that carried only tool calls)
 * contributes nothing rather than a blank row.
 */
export function withDurableTurns(
  transcript: Transcript,
  turns: readonly DurableTurn[],
): Transcript {
  const rows: TranscriptRow[] = [];
  let index = 0;
  for (const turn of turns) {
    index += 1;
    const text = turn.text ?? "";
    if (text === "") continue;
    rows.push({
      id: `durable-${transcript.runId}-${index}`,
      role: turn.role === "user" ? "user" : "assistant",
      kind: turn.role === "user" ? "user_text" : "assistant_text",
      text,
      streaming: false,
      failed: false,
    });
  }
  return { ...transcript, rows: [...transcript.rows, ...rows] };
}

/** Exported for the row-folding tests: the delta event types. */
export const DELTA_EVENT_TYPES = {
  text: EVENT_TEXT_DELTA,
  think: EVENT_THINK_DELTA,
} as const;
