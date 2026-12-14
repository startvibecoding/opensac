//
// The single owner of the pending-decision deadline (proposal §12.2.4: "超时
// 终态化归 Runtime，UI 只渲染倒计时").
//
// Before this module existed the deadline lived in two places that could not
// agree: ACP computed it from its own negotiated timeout and persisted
// `expiresAt` itself, while the Core/Runtime path persisted no deadline at all,
// so a front end that is not ACP had nothing to count down and no terminal state
// to fall back to. Every entry point now asks here how long a pending
// approval/question may wait, and the value it gets back is the same one that is
// persisted durably, projected to the front end, and enforced by the Runtime.
//
// ACP keeps its client-negotiated timeout — it arrives as a *requested* input
// rather than being computed in the adapter, which is the same "policy, not
// forks" rule the rest of the Runtime follows.

/** Product default for one pending decision: five minutes. */
export const DEFAULT_DECISION_DEADLINE_MS = 5 * 60 * 1000;

/** Where an effective deadline came from (diagnostics and tests). */
export type DecisionDeadlineSource =
  "requested" | "settings" | "default" | "none";

/** One resolved decision deadline. */
export interface DecisionDeadline {
  /** Effective wait in milliseconds; 0 means "wait for a human, forever". */
  readonly timeoutMs: number;
  readonly source: DecisionDeadlineSource;
  /** The deadline instant, or undefined when there is no deadline. */
  readonly expiresAt?: Date;
}

/** Inputs to one deadline resolution. */
export interface DecisionDeadlineInput {
  /**
   * Adapter/client-negotiated wait in milliseconds. A positive value wins over
   * settings; a negative value disables the deadline explicitly; 0 means "not
   * negotiated" and falls through to settings.
   */
  requestedMs?: number;
  /**
   * Settings-resolved wait in milliseconds. undefined means unset; a negative
   * value disables the deadline explicitly; 0 means unset.
   */
  settingsMs?: number;
  /** Product default applied when neither input carries a value. */
  defaultMs?: number;
  /** Injectable clock (tests). */
  now?: Date;
}

/** The minimal settings shape this owner reads. */
export interface DecisionDeadlineSettings {
  decision?: { timeoutMs?: number } | undefined;
}

/**
 * Resolves the deadline of one pending decision.
 *
 * Precedence is requested → settings → product default, with an explicit
 * negative value meaning "no deadline" at either level. The result is a value,
 * never a side effect: callers persist `expiresAt`, project it, and enforce it
 * from the same object.
 */
export function resolveDecisionDeadline(
  input: DecisionDeadlineInput = {},
): DecisionDeadline {
  const now = input.now ?? new Date();
  const requested = normalizeTimeout(input.requestedMs);
  if (requested !== undefined) {
    return deadlineFor(requested.timeoutMs, "requested", now);
  }
  const settings = normalizeTimeout(input.settingsMs);
  if (settings !== undefined) {
    return deadlineFor(settings.timeoutMs, "settings", now);
  }
  const fallback = input.defaultMs ?? DEFAULT_DECISION_DEADLINE_MS;
  return deadlineFor(
    fallback > 0 ? fallback : 0,
    fallback > 0 ? "default" : "none",
    now,
  );
}

/** Reads the settings-resolved decision timeout, or undefined when unset. */
export function decisionDeadlineMsFromSettings(
  settings: DecisionDeadlineSettings | undefined,
): number | undefined {
  const value = settings?.decision?.timeoutMs;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.trunc(value);
}

/**
 * Milliseconds left on one persisted deadline, or undefined when there is none.
 * A deadline in the past reports 0 rather than a negative remainder so a front
 * end can render "expired" without inventing its own clamp.
 */
export function decisionRemainingMs(
  expiresAt: Date | string | undefined,
  now: Date = new Date(),
): number | undefined {
  const ms = deadlineMillis(expiresAt);
  if (ms === undefined) return undefined;
  const remaining = ms - now.getTime();
  return remaining > 0 ? remaining : 0;
}

/** Parses one persisted deadline value, tolerating the JSON string form. */
export function decisionDeadlineMillis(
  expiresAt: Date | string | undefined,
): number | undefined {
  return deadlineMillis(expiresAt);
}

function deadlineMillis(
  expiresAt: Date | string | undefined,
): number | undefined {
  if (expiresAt instanceof Date) {
    const ms = expiresAt.getTime();
    return isNaN(ms) ? undefined : ms;
  }
  if (typeof expiresAt === "string" && expiresAt !== "") {
    const ms = new Date(expiresAt).getTime();
    return isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

interface NormalizedTimeout {
  timeoutMs: number;
}

/**
 * Normalizes one input timeout. `undefined` means "not supplied", so the next
 * level decides; a negative value is an explicit "no deadline"; zero is treated
 * as unset at every level, matching how the adapters read their own option
 * fields (`if (permissionTimeoutMs > 0) return it; return default`).
 */
function normalizeTimeout(
  value: number | undefined,
): NormalizedTimeout | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  if (truncated === 0) return undefined;
  if (truncated < 0) return { timeoutMs: 0 };
  return { timeoutMs: truncated };
}

function deadlineFor(
  timeoutMs: number,
  source: DecisionDeadlineSource,
  now: Date,
): DecisionDeadline {
  if (timeoutMs <= 0) return { timeoutMs: 0, source: "none" };
  return {
    timeoutMs,
    source,
    expiresAt: new Date(now.getTime() + timeoutMs),
  };
}
