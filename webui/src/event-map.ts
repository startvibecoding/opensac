// The canonical event → display-node map for the conversation screen (W2).
//
// This is the single translation point between the Core's canonical event
// vocabulary and what the screen renders. Two rules it exists to keep:
//
//   1. every key comes from `sdk/events` — no event number is written by hand
//      (proposal §12.3 finding 1), and the coverage test below fails if the
//      canonical vocabulary gains a type this table does not mention;
//   2. an unknown type is ignored, never fatal — a newer Core talking to an
//      older front end must degrade, not crash.
//
// Rendering lives in the screen components; this module only classifies.

import {
  EVENT_AGENT_END,
  EVENT_AGENT_START,
  EVENT_BUDGET_PRESSURE,
  EVENT_COMPACTION_END,
  EVENT_COMPACTION_START,
  EVENT_CONTEXT_PRESSURE,
  EVENT_DONE,
  EVENT_ERROR,
  EVENT_HOSTED_ITEM,
  EVENT_MESSAGE_END,
  EVENT_MESSAGE_START,
  EVENT_MESSAGE_UPDATE,
  EVENT_PLAN_UPDATE,
  EVENT_QUESTION_REQUEST,
  EVENT_QUESTION_RESPONSE,
  EVENT_RETRY,
  EVENT_RUN_FINISHED,
  EVENT_STATUS,
  EVENT_TEXT_DELTA,
  EVENT_THINK_DELTA,
  EVENT_TOOL_APPROVAL_REQUEST,
  EVENT_TOOL_APPROVAL_RESPONSE,
  EVENT_TOOL_CALL,
  EVENT_TOOL_EXECUTION_END,
  EVENT_TOOL_EXECUTION_START,
  EVENT_TOOL_EXECUTION_UPDATE,
  EVENT_TOOL_RESULT,
  EVENT_TURN_END,
  EVENT_TURN_START,
  EVENT_TYPES,
  EVENT_USAGE,
  type EventType,
} from "../../sdk/events/mod.ts";

/** What one canonical event becomes on screen. */
export type DisplayNodeKind =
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
  | "terminal"
  | "ignored";

/** The classification of one canonical event. */
export interface DisplayNode {
  kind: DisplayNodeKind;
  /** True when the node must be appended to the transcript. */
  readonly visible: boolean;
}

const IGNORED: DisplayNode = { kind: "ignored", visible: false };

/**
 * The map. Keys are canonical constants; the values say which row the screen
 * renders. An event that only advances internal state is classified `ignored`
 * rather than omitted from the table, so the coverage test still sees it.
 */
const DISPLAY_NODES: ReadonlyMap<EventType, DisplayNode> = new Map<
  EventType,
  DisplayNode
>([
  [EVENT_TEXT_DELTA, { kind: "assistant_text", visible: true }],
  [EVENT_THINK_DELTA, { kind: "reasoning", visible: true }],
  [EVENT_TOOL_CALL, { kind: "tool_call", visible: true }],
  [EVENT_TOOL_EXECUTION_START, { kind: "tool_call", visible: true }],
  [EVENT_TOOL_EXECUTION_UPDATE, { kind: "tool_call", visible: true }],
  [EVENT_TOOL_EXECUTION_END, { kind: "tool_call", visible: true }],
  [EVENT_TOOL_RESULT, { kind: "tool_result", visible: true }],
  [EVENT_TOOL_APPROVAL_REQUEST, { kind: "approval_request", visible: true }],
  [EVENT_TOOL_APPROVAL_RESPONSE, { kind: "approval_request", visible: true }],
  [EVENT_QUESTION_REQUEST, { kind: "question_request", visible: true }],
  [EVENT_QUESTION_RESPONSE, { kind: "question_request", visible: true }],
  [EVENT_PLAN_UPDATE, { kind: "plan", visible: true }],
  [EVENT_RETRY, { kind: "retry", visible: true }],
  [EVENT_COMPACTION_START, { kind: "compaction", visible: true }],
  [EVENT_COMPACTION_END, { kind: "compaction", visible: true }],
  [EVENT_CONTEXT_PRESSURE, { kind: "context_pressure", visible: true }],
  [EVENT_BUDGET_PRESSURE, { kind: "context_pressure", visible: true }],
  [EVENT_USAGE, { kind: "usage", visible: true }],
  [EVENT_RUN_FINISHED, { kind: "terminal", visible: true }],
  [EVENT_ERROR, { kind: "terminal", visible: true }],
  // Hosted items are rendered by the tool/message row that carries them.
  [EVENT_HOSTED_ITEM, IGNORED],
  // Message boundaries, agent/turn lifecycle, status, and done advance internal
  // state only; the run's terminal row comes from RUN_FINISHED.
  [EVENT_MESSAGE_START, IGNORED],
  [EVENT_MESSAGE_UPDATE, IGNORED],
  [EVENT_MESSAGE_END, IGNORED],
  [EVENT_AGENT_START, IGNORED],
  [EVENT_AGENT_END, IGNORED],
  [EVENT_TURN_START, IGNORED],
  [EVENT_TURN_END, IGNORED],
  [EVENT_STATUS, IGNORED],
  [EVENT_DONE, IGNORED],
]);

/** Classifies one canonical event type. Unknown types are ignored, not fatal. */
export function displayNodeFor(type: EventType): DisplayNode {
  return DISPLAY_NODES.get(type) ?? IGNORED;
}

/** Every canonical event type this map knows about (for the coverage test). */
export function mappedEventTypes(): EventType[] {
  return [...DISPLAY_NODES.keys()];
}

/** Every canonical event type the vocabulary defines. */
export function canonicalEventTypes(): readonly EventType[] {
  return EVENT_TYPES;
}
