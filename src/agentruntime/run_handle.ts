import type { ExecutionRuntime } from "./execution.ts";
import {
  DECISION_APPROVAL,
  DECISION_QUESTION,
  type DecisionKind,
  type DecisionRequest,
  type DecisionResolution,
  DecisionService,
} from "./decision.ts";
import { recordDecisionEvent } from "./decision_events.ts";
import { type RunState } from "./run_state.ts";

export const decisionSourceRuntime = "runtime";

/** Payload reason recorded when a pending decision hit its deadline. */
export const DECISION_TIMEOUT_REASON = "decision deadline exceeded";

export function decisionTerminalStatus(state: RunState): string {
  switch (state) {
    case "cancelled":
    case "cancelling":
      return "cancelled";
    default:
      return "timed_out";
  }
}

export interface RuntimeRunOptions {
  execution?: ExecutionRuntime;
  decisions?: DecisionService;
  runId: string;
  sessionId?: string;
  sessionDir?: string;
  mode?: string;
  model?: string;
  source?: string;
  /**
   * Resolved pending-decision deadline in milliseconds, as produced by
   * `resolveDecisionDeadline`. Zero (or absent) means the run waits for a human
   * for as long as it lives, which is what the foreground TUI keeps doing.
   */
  decisionDeadlineMs?: number;
}

/** Front-end-neutral decision/cancellation handle for one Core-owned Run. */
export class RuntimeRun {
  readonly execution?: ExecutionRuntime;
  readonly decisions?: DecisionService;
  readonly runId: string;
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly mode: string;
  readonly model: string;
  readonly source: string;
  readonly decisionDeadlineMs: number;
  /**
   * The deadline granted to each pending decision of this run, keyed by the
   * canonical request id. Registration mints one instant and every later reader
   * (the enforcement timer, the durable record, the front-end projection) sees
   * the same value, so a countdown can never disagree with the terminal state.
   */
  readonly #deadlines = new Map<string, Date>();

  constructor(options: RuntimeRunOptions) {
    this.execution = options.execution;
    this.decisions = options.decisions;
    this.runId = options.runId;
    this.sessionId = options.sessionId ?? "";
    this.sessionDir = options.sessionDir ?? "";
    this.mode = options.mode ?? "";
    this.model = options.model ?? "";
    this.source = options.source ?? decisionSourceRuntime;
    this.decisionDeadlineMs =
      options.decisionDeadlineMs !== undefined && options.decisionDeadlineMs > 0
        ? Math.trunc(options.decisionDeadlineMs)
        : 0;
  }

  /**
   * Registers one pending decision. `payload` is the adapter's request body and
   * is persisted beside the record so a reconnecting front end can be re-issued
   * the same request it never answered (first-response-wins stays with the
   * DecisionService, the durable ledger stays canonical).
   */
  registerDecision(
    id: string,
    kind: DecisionKind,
    payload?: unknown,
    target?: DecisionRequest["target"],
  ): string | undefined {
    if (this.decisions === undefined) return undefined;
    try {
      this.decisions.register({
        id,
        runId: this.runId,
        sessionId: this.sessionId,
        kind,
        ...(target === undefined ? {} : { target }),
      });
    } catch (error) {
      return (error as Error).message;
    }
    const expiresAt = this.#grantDeadline(id);
    this.persistDecision(id, kind, "pending", "", payload, expiresAt);
    return undefined;
  }

  /**
   * The deadline granted to one pending decision, or undefined when this run
   * does not bound its decisions. Called after a successful registration.
   */
  deadlineFor(id: string): Date | undefined {
    return this.#deadlines.get(id);
  }

  bindDecision(id: string, resolve: (value: string) => void): void {
    this.decisions?.bind(id, resolve);
  }

  persistDecision(
    id: string,
    kind: DecisionKind,
    status: string,
    value: string,
    payload?: unknown,
    expiresAt?: Date,
  ): void {
    if (!this.sessionDir || !this.sessionId || !this.runId) return;
    if (this.execution === undefined) return;
    recordDecisionEvent(
      {
        record: (event) => this.execution!.recordEvent(event),
      },
      {
        request: { id, runId: this.runId, sessionId: this.sessionId, kind },
        status,
        value,
        payload,
        expiresAt,
        source: this.source,
        mode: this.mode,
      },
    );
  }

  /**
   * Terminalizes one pending decision that reached its deadline.
   *
   * This is the Runtime half of §12.2.4: the wait ends in a durable
   * `timed_out` transition (never a silent hang and never a fake "resolved"),
   * the pending entry leaves the DecisionService so a late answer loses
   * first-response-wins, and the caller denies the tool call. Returns false when
   * the decision was already terminal, which is what a race with a human answer
   * looks like.
   */
  timeoutDecision(id: string, kind: DecisionKind, reason: string): boolean {
    this.#deadlines.delete(id);
    if (this.decisions === undefined) return false;
    // Checked before committing: the DecisionService treats a repeat of an
    // identical resolution as an idempotent retry (so a failed durable commit
    // can be replayed), which would otherwise look like a fresh timeout.
    if (!this.decisions.pending().some((request) => request.id === id)) {
      return false;
    }
    try {
      this.decisions.resolveWith(
        { id, kind, status: "timed_out", value: "" },
        () => {
          this.persistDecision(id, kind, "timed_out", "", { reason });
        },
      );
    } catch {
      // Already answered, cancelled, or terminal: the first outcome wins.
      return false;
    }
    return true;
  }

  cancelDecision(id: string, kind: DecisionKind, reason: string): void {
    this.#deadlines.delete(id);
    try {
      this.decisions?.resolveWith(
        { id, kind, status: "cancelled", value: "" },
        () => {
          this.persistDecision(id, kind, "cancelled", "", { reason });
        },
      );
    } catch {
      // First terminal transition wins.
    }
  }

  resolveDecision(
    id: string,
    kind: DecisionKind,
    value: string,
    review?: import("../agent/agent_approval.ts").ApprovalReviewAudit,
  ): void {
    this.#deadlines.delete(id);
    this.decisions?.resolveWith(
      {
        id,
        kind,
        status: "resolved",
        value,
        ...(review === undefined ? {} : { review }),
      },
      () => {
        this.persistDecision(id, kind, "resolved", value, {
          value,
          ...(review === undefined ? {} : { review }),
        });
      },
    );
  }

  clearDecisions(state: RunState): void {
    if (this.decisions === undefined) return;
    const status = decisionTerminalStatus(state);
    for (const request of this.decisions.clearRunWithValue(this.runId, "")) {
      this.persistDecision(request.id, request.kind, status, "", {
        reason: "Runtime run ended before the decision was resolved",
      });
    }
    this.#deadlines.clear();
  }

  /** Mints (or reuses) the deadline of one pending decision. */
  #grantDeadline(id: string): Date | undefined {
    const existing = this.#deadlines.get(id);
    if (existing !== undefined) return existing;
    if (this.decisionDeadlineMs <= 0) return undefined;
    const expiresAt = new Date(Date.now() + this.decisionDeadlineMs);
    this.#deadlines.set(id, expiresAt);
    return expiresAt;
  }

  finish(state: RunState): void {
    this.clearDecisions(state);
    this.execution?.finishWithState(this.runId, state);
  }

  waitForApproval(): void {
    this.execution?.waitForApproval(this.runId);
  }

  waitForQuestion(): void {
    this.execution?.waitForQuestion(this.runId);
  }

  resume(): void {
    this.execution?.resume(this.runId);
  }

  cancel(): boolean {
    return this.execution?.cancel() ?? false;
  }
}

export { DECISION_APPROVAL, DECISION_QUESTION };
export type { DecisionKind, DecisionRequest, DecisionResolution };
