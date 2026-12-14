// The public event vocabulary for front ends (`opensac/sdk/events`).
//
// A WebUI, a desktop renderer, or any other projection must consume the
// canonical Agent/Runtime event numbers through this module instead of
// hard-coding them: the numbers are an internal detail of `src/agent/events.ts`
// (with aliases), and the W0 spike proved how easy they are to get wrong when
// copied by hand (proposal §12.3 finding 1).
//
// This module is the public mirror of the canonical vocabulary. It deliberately
// does not import `src/` (the SDK boundary); instead `src/agentruntime` keeps a
// parity test that fails when the two drift apart.

/** One canonical event type: a stable numeric tag. */
export type EventType = number;

/** The canonical Agent event vocabulary, mirrored from `src/agent/events.ts`. */
export const EVENT_AGENT_START: EventType = 0;
export const EVENT_AGENT_END: EventType = 1;
export const EVENT_TURN_START: EventType = 2;
export const EVENT_TURN_END: EventType = 3;
export const EVENT_MESSAGE_START: EventType = 4;
export const EVENT_MESSAGE_UPDATE: EventType = 5;
export const EVENT_MESSAGE_END: EventType = 6;
export const EVENT_TEXT_DELTA: EventType = 7;
export const EVENT_THINK_DELTA: EventType = 8;
export const EVENT_HOSTED_ITEM: EventType = 9;
export const EVENT_TOOL_CALL: EventType = 10;
export const EVENT_TOOL_EXECUTION_START: EventType = 11;
export const EVENT_TOOL_EXECUTION_UPDATE: EventType = 12;
export const EVENT_TOOL_EXECUTION_END: EventType = 13;
export const EVENT_TOOL_RESULT: EventType = 14;
export const EVENT_TOOL_APPROVAL_REQUEST: EventType = 15;
export const EVENT_TOOL_APPROVAL_RESPONSE: EventType = 16;
export const EVENT_QUESTION_REQUEST: EventType = 17;
export const EVENT_QUESTION_RESPONSE: EventType = 18;
export const EVENT_PLAN_UPDATE: EventType = 19;
export const EVENT_STATUS: EventType = 20;
export const EVENT_DONE: EventType = 21;
export const EVENT_ERROR: EventType = 22;
export const EVENT_USAGE: EventType = 23;
export const EVENT_RETRY: EventType = 24;
export const EVENT_COMPACTION_START: EventType = 25;
export const EVENT_COMPACTION_END: EventType = 26;
export const EVENT_CONTEXT_PRESSURE: EventType = 27;
export const EVENT_BUDGET_PRESSURE: EventType = 28;
export const EVENT_RUN_FINISHED: EventType = 29;

/** Terminal task statuses of one run. */
export type TaskStatus = string;
export const TASK_SUCCESS: TaskStatus = "success";
export const TASK_INCOMPLETE: TaskStatus = "incomplete";
export const TASK_ERROR: TaskStatus = "error";
/** Alias kept for wire compatibility with the canonical vocabulary. */
export const TASK_FAILED: TaskStatus = TASK_ERROR;
export const TASK_CANCELED: TaskStatus = "canceled";

/** Tool execution states projected for a tool row. */
export type ToolExecutionState = string;
export const TOOL_EXECUTION_COMPLETED = "completed" as const;
export const TOOL_EXECUTION_FAILED = "failed" as const;
export const TOOL_EXECUTION_INTERRUPTED = "interrupted" as const;
export const TOOL_EXECUTION_REUSED = "reused" as const;

/** Every canonical event type, in numeric order (coverage tests iterate it). */
export const EVENT_TYPES: readonly EventType[] = [
  EVENT_AGENT_START,
  EVENT_AGENT_END,
  EVENT_TURN_START,
  EVENT_TURN_END,
  EVENT_MESSAGE_START,
  EVENT_MESSAGE_UPDATE,
  EVENT_MESSAGE_END,
  EVENT_TEXT_DELTA,
  EVENT_THINK_DELTA,
  EVENT_HOSTED_ITEM,
  EVENT_TOOL_CALL,
  EVENT_TOOL_EXECUTION_START,
  EVENT_TOOL_EXECUTION_UPDATE,
  EVENT_TOOL_EXECUTION_END,
  EVENT_TOOL_RESULT,
  EVENT_TOOL_APPROVAL_REQUEST,
  EVENT_TOOL_APPROVAL_RESPONSE,
  EVENT_QUESTION_REQUEST,
  EVENT_QUESTION_RESPONSE,
  EVENT_PLAN_UPDATE,
  EVENT_STATUS,
  EVENT_DONE,
  EVENT_ERROR,
  EVENT_USAGE,
  EVENT_RETRY,
  EVENT_COMPACTION_START,
  EVENT_COMPACTION_END,
  EVENT_CONTEXT_PRESSURE,
  EVENT_BUDGET_PRESSURE,
  EVENT_RUN_FINISHED,
];

/**
 * The outer frame of one Core run event, as delivered by `run.event`
 * notifications and returned by `run.events.replay`.
 *
 * `eventType` is the Core's own label for the frame. It is deliberately a
 * `string`, not a closed union: the Core names a frame by its semantic kind
 * (`run_started`, `text_delta`, `thinking_delta`, `run_finished`, or the
 * generic `agent_event`) so a protocol consumer may route on it without
 * unpacking the payload, and that set grows with the runtime. The canonical
 * event itself always travels in `payload.agentEvent` (see
 * {@link agentEventOf}), so a front end that wants the vocabulary reads that,
 * not the label.
 */
export interface CoreRuntimeEventFrame {
  sessionId: string;
  runId: string;
  sequence: number;
  eventType: string;
  payload: Record<string, unknown>;
  terminal: boolean;
}

/** The inner canonical Agent event carried by a run frame. */
export interface CoreAgentEvent {
  type: EventType;
  [key: string]: unknown;
}

/**
 * Reports whether one frame carries a canonical Agent event.
 *
 * The check is on the payload, not the frame label: every frame that carries an
 * Agent event embeds it as `payload.agentEvent`, whether the Core labeled the
 * frame `agent_event` or a semantic kind such as `text_delta`. Keying on the
 * label would silently drop live assistant text (the Core labels a text frame
 * `text_delta`), so the label is never consulted here. A payload object without
 * the canonical numeric `type` is not an Agent event and is rejected.
 */
export function isAgentEventFrame(
  frame: CoreRuntimeEventFrame,
): frame is CoreRuntimeEventFrame & {
  payload: { agentEvent: CoreAgentEvent };
} {
  const agentEvent = frame.payload["agentEvent"];
  if (agentEvent === null || typeof agentEvent !== "object") return false;
  const type = (agentEvent as Record<string, unknown>)["type"];
  return typeof type === "number" && Number.isInteger(type);
}

/** Extracts the canonical Agent event of one frame, when it carries one. */
export function agentEventOf(
  frame: CoreRuntimeEventFrame,
): CoreAgentEvent | undefined {
  if (!isAgentEventFrame(frame)) return undefined;
  return frame.payload.agentEvent;
}
