//
// `DecisionService` owns pending decision identity and first-response-wins
// semantics for Approval/Question. Protocol-specific payloads and rendering
// remain in adapters. Go's `sync.Mutex` is dropped (Node is single-threaded);
// the `(DecisionRequest, error)` multiple return maps to a returned request
// that throws on failure.

import { type ApprovalReviewAudit } from "../agent/agent_approval.ts";
import { type DecisionRecord } from "./decision_record.ts";
import { replayDecisions } from "./decision_replay.ts";

/** Identifies an interactive decision that can pause a run. */
export type DecisionKind = string;

export const DECISION_APPROVAL: DecisionKind = "approval";
export const DECISION_QUESTION: DecisionKind = "question";

/** The one-shot target bound to an approval decision. */
export interface ApprovalTarget {
  callId: string;
  operation: string;
  scope: string;
  deadline?: Date;
}

/** Internal ownership handle for one in-flight AI approval review. */
export interface ApprovalReviewReservation {
  started: boolean;
  cancel: (() => void) | null;
  issued?: ApprovalReviewAudit;
  audit?: ApprovalReviewAudit;
}

/** The adapter-neutral identity of a pending decision. */
export interface DecisionRequest {
  id: string;
  runId: string;
  sessionId?: string;
  kind: DecisionKind;
  /** Adapter-owned resume callback bound after registration. */
  resolve?: (value: string) => void;
  /** Approval target bound by the Runtime, used for review/take-over. */
  target?: ApprovalTarget;
  /** Internal AI review reservation once one was claimed for this approval. */
  review?: ApprovalReviewReservation;
  /** Audit recorded when a user takes the review over manually. */
  manual?: ApprovalReviewAudit;
}

/** The adapter-neutral result of resolving a decision. */
export interface DecisionResolution {
  id: string;
  kind?: DecisionKind;
  status: string;
  value?: string;
  /** Audit metadata for an AI-reviewed approval decision. */
  review?: ApprovalReviewAudit;
}

/**
 * Owns pending decision identity and first-response-wins semantics.
 */
export class DecisionService {
  #pending = new Map<string, DecisionRequest>();
  #resolvers = new Map<string, (value: string) => void>();
  #resolving = new Set<string>();
  #resolved = new Map<string, DecisionResolution>();
  #resolvedRequests = new Map<string, DecisionRequest>();

  /**
   * Claims the one AI-review slot for a pending approval. Only one review may
   * be scheduled for a decision, and a take-over or manual resolution revokes
   * its later submission eligibility. The returned callback reports whether
   * the reservation is still live and records the issued audit.
   */
  reserveApprovalReview(
    id: string,
    cancel: () => void,
  ): ((start: boolean, audit?: ApprovalReviewAudit) => boolean) | null {
    if (id === "" || typeof cancel !== "function") return null;
    const request = this.#pending.get(id);
    if (
      request === undefined ||
      request.kind !== DECISION_APPROVAL ||
      this.#resolving.has(id) ||
      request.review !== undefined ||
      request.manual !== undefined ||
      (request.target?.deadline !== undefined &&
        Date.now() >= request.target.deadline.getTime())
    ) {
      return null;
    }
    const reservation: ApprovalReviewReservation = {
      started: false,
      cancel,
    };
    request.review = reservation;
    return (start: boolean, audit?: ApprovalReviewAudit): boolean => {
      const current = this.#pending.get(id);
      if (
        current === undefined ||
        current.review !== reservation ||
        this.#resolving.has(id) ||
        reservation.cancel === null ||
        (start && reservation.started)
      ) {
        return false;
      }
      const deadline = current.target?.deadline;
      if (deadline !== undefined && Date.now() >= deadline.getTime()) {
        return false;
      }
      if (start) {
        reservation.started = true;
      } else if (audit !== undefined) {
        if (!reservation.started || reservation.audit !== undefined) {
          return false;
        }
        reservation.issued = { ...audit };
        reservation.audit = audit;
      }
      return reservation.started;
    };
  }

  /** Audits the manual takeover attempt for one active review reservation. */
  reviewAttempt(id: string): ApprovalReviewAudit | undefined {
    const request = this.#pending.get(id);
    if (request === undefined) return undefined;
    if (request.manual !== undefined) return { ...request.manual };
    if (request.review === undefined) return undefined;
    return manualReviewAttempt(request);
  }

  /**
   * Revokes the AI reviewer's submission eligibility for one pending approval.
   * Returns true when a live reviewer was taken over; the caller then falls
   * back to manual approval on the same pending request ID.
   */
  takeOverApprovalReview(id: string): boolean {
    if (id === "") return false;
    const request = this.#pending.get(id);
    if (request === undefined || request.kind !== DECISION_APPROVAL)
      return false;
    if (this.#resolving.has(id)) return false;
    if (
      request.target?.deadline !== undefined &&
      Date.now() >= request.target.deadline.getTime()
    ) {
      return false;
    }
    const review = request.review;
    if (review === undefined || review.cancel === null) return false;
    if (request.manual === undefined) {
      request.manual = manualReviewAttempt(request);
    }
    const cancel = review.cancel;
    review.cancel = null;
    review.audit = undefined;
    try {
      cancel();
    } catch {
      // The reviewer is best-effort to stop; eligibility is already revoked.
    }
    return true;
  }

  /** Reports whether one pending approval was taken over by the user. */
  wasTakenOverApprovalReview(id: string): boolean {
    return this.#pending.get(id)?.manual !== undefined;
  }

  /**
   * Restores the latest pending durable decisions without binding protocol
   * callbacks. Rehydration is idempotent for an already identical pending
   * decision.
   */
  rehydrate(records: DecisionRecord[]): DecisionRequest[] {
    const pending = replayDecisions(records);
    const ids = [...pending.keys()].sort();

    const result: DecisionRequest[] = [];
    for (const id of ids) {
      const record = pending.get(id)!;
      const request: DecisionRequest = {
        id: record.id,
        runId: record.runId,
        sessionId: record.sessionId,
        kind: record.kind,
      };
      const existing = this.#pending.get(id);
      if (existing !== undefined) {
        if (
          existing.runId !== request.runId ||
          existing.sessionId !== request.sessionId ||
          existing.kind !== request.kind
        ) {
          throw new Error(
            `rehydrated decision conflicts with pending decision: ${id}`,
          );
        }
        result.push(existing);
        continue;
      }
      this.#pending.set(id, request);
      result.push(request);
    }
    return result;
  }

  register(request: DecisionRequest): void {
    if (request.id === "" || request.runId === "") {
      throw new Error("decision ID and run ID are required");
    }
    if (
      request.kind !== DECISION_APPROVAL &&
      request.kind !== DECISION_QUESTION
    ) {
      throw new Error(`unsupported decision kind: ${request.kind}`);
    }
    if (this.#pending.has(request.id)) {
      throw new Error(`decision already pending: ${request.id}`);
    }
    const prior = this.#resolved.get(request.id);
    if (prior !== undefined) {
      throw new Error(
        `decision was already resolved: ${request.id} (${prior.status})`,
      );
    }
    this.#pending.set(request.id, request);
  }

  /**
   * Associates an adapter-owned resume callback with a registered decision.
   * The callback must succeed before `resolve` consumes the pending decision.
   */
  bind(id: string, resolve: (value: string) => void): void {
    if (id === "" || resolve === undefined || resolve === null) {
      throw new Error("decision ID and resolve callback are required");
    }
    if (!this.#pending.has(id)) {
      throw new Error(`decision is not pending: ${id}`);
    }
    this.#resolvers.set(id, resolve);
  }

  resolve(resolution: DecisionResolution): DecisionRequest {
    return this.#resolveWith(resolution, undefined);
  }

  /**
   * Performs the adapter persistence commit before consuming the pending
   * request. A callback or commit failure leaves the request retryable.
   */
  resolveWith(
    resolution: DecisionResolution,
    commit?: (request: DecisionRequest) => void,
  ): DecisionRequest {
    return this.#resolveWith(resolution, commit);
  }

  #resolveWith(
    resolution: DecisionResolution,
    commit?: (request: DecisionRequest) => void,
  ): DecisionRequest {
    if (resolution.status === "") {
      resolution = { ...resolution, status: "resolved" };
    }
    const request = this.#pending.get(resolution.id);
    if (request === undefined) {
      const prior = this.#resolved.get(resolution.id);
      if (prior !== undefined) {
        if (
          (resolution.kind === undefined ||
            resolution.kind === "" ||
            resolution.kind === prior.kind) &&
          resolution.status === prior.status &&
          (resolution.value ?? "") === (prior.value ?? "")
        ) {
          const priorRequest = this.#resolvedRequests.get(resolution.id);
          if (priorRequest !== undefined) return priorRequest;
          return { id: resolution.id, runId: "", kind: prior.kind ?? "" };
        }
        throw new Error(`decision was already resolved: ${resolution.id}`);
      }
      throw new Error(`decision is no longer pending: ${resolution.id}`);
    }
    if (
      resolution.kind !== undefined &&
      resolution.kind !== "" &&
      resolution.kind !== request.kind
    ) {
      throw new Error(`decision kind mismatch: ${resolution.id}`);
    }
    if (
      request.kind === DECISION_APPROVAL &&
      resolution.status === "resolved" &&
      request.target?.deadline !== undefined &&
      Date.now() >= request.target.deadline.getTime()
    ) {
      throw new Error(`approval expired: ${resolution.id}`);
    }
    if (
      resolution.review !== undefined &&
      !reviewAcceptsResolution(request, resolution)
    ) {
      throw new Error(`approval review is no longer active: ${resolution.id}`);
    }
    if (this.#resolving.has(resolution.id)) {
      throw new Error(
        `decision resolution is already in progress: ${resolution.id}`,
      );
    }
    const resolver = this.#resolvers.get(resolution.id);
    const review = request.review;
    if (review !== undefined && review.cancel !== null) {
      const cancel = review.cancel;
      review.cancel = null;
      review.audit = undefined;
      try {
        cancel();
      } catch {
        // The reviewer is best-effort to stop; first response still wins.
      }
    }
    this.#resolving.add(resolution.id);
    const value = resolution.value ?? "";
    if (resolver !== undefined) {
      try {
        resolver(value);
      } catch (err) {
        this.#resolving.delete(resolution.id);
        throw err;
      }
      // The resume callback already fired. Drop it so a retry after a failed
      // commit cannot resume the same decision twice.
      this.#resolvers.delete(resolution.id);
    }
    if (commit !== undefined) {
      try {
        commit(request);
      } catch (err) {
        this.#resolving.delete(resolution.id);
        throw err;
      }
    }
    this.#resolving.delete(resolution.id);
    this.#pending.delete(resolution.id);
    this.#resolvers.delete(resolution.id);
    this.#resolved.set(resolution.id, resolution);
    this.#resolvedRequests.set(resolution.id, request);
    return request;
  }

  /**
   * Removes all decisions for a Run and invokes their resolver callbacks with
   * the supplied value. Used for cancellation and timeout paths where no
   * protocol resolution is available.
   */
  clearRunWithValue(runId: string, value: string): DecisionRequest[] {
    if (runId === "") return [];
    const requests: DecisionRequest[] = [];
    const callbacks = new Map<string, (value: string) => void>();
    for (const [id, request] of this.#pending) {
      if (request.runId !== runId) continue;
      requests.push(request);
      const resolver = this.#resolvers.get(id);
      if (resolver !== undefined) callbacks.set(id, resolver);
      const review = request.review;
      if (review !== undefined && review.cancel !== null) {
        const cancelReview = review.cancel;
        review.cancel = null;
        review.audit = undefined;
        try {
          cancelReview();
        } catch {
          // The review is already stopped; clearing proceeds regardless.
        }
      }
      this.#resolving.add(id);
    }
    const cleared: DecisionRequest[] = [];
    for (const request of requests) {
      let callbackErr: Error | null = null;
      const callback = callbacks.get(request.id);
      if (callback !== undefined) {
        try {
          callback(value);
        } catch (err) {
          callbackErr = err instanceof Error ? err : new Error(String(err));
        }
      }
      this.#resolving.delete(request.id);
      if (callbackErr === null) {
        this.#pending.delete(request.id);
        this.#resolvers.delete(request.id);
        this.#resolved.set(request.id, {
          id: request.id,
          kind: request.kind,
          status: "cancelled",
          value,
        });
        this.#resolvedRequests.set(request.id, request);
        cleared.push(request);
      }
    }
    return cleared;
  }

  /**
   * Removes all decisions for a Run like `clearRunWithValue` with an empty
   * value, so a pending approval/question wait is never left hanging. A
   * decision whose callback fails stays pending so the clear can be retried.
   */
  clearRun(runId: string): DecisionRequest[] {
    return this.clearRunWithValue(runId, "");
  }

  pending(): DecisionRequest[] {
    return [...this.#pending.values()];
  }
}

function manualReviewAttempt(request: DecisionRequest): ApprovalReviewAudit {
  const scope =
    request.target !== undefined && request.target.scope !== ""
      ? request.target.scope
      : "tool_once";
  return {
    reviewer: "approval-review",
    model: "",
    verdict: "",
    reasonCode: "manual_takeover",
    scope,
    toolCallId: request.target?.callId ?? "",
    operation: request.target?.operation ?? "",
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
}

function sameApprovalAudit(
  left: ApprovalReviewAudit | undefined,
  right: ApprovalReviewAudit | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  return (
    left.reviewer === right.reviewer &&
    left.model === right.model &&
    left.verdict === right.verdict &&
    left.reasonCode === right.reasonCode &&
    left.scope === right.scope &&
    (left.toolCallId ?? "") === (right.toolCallId ?? "") &&
    (left.operation ?? "") === (right.operation ?? "") &&
    left.durationMs === right.durationMs &&
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens
  );
}

function reviewAcceptsResolution(
  request: DecisionRequest,
  resolution: DecisionResolution,
): boolean {
  const review = request.review;
  const audit = resolution.review;
  if (review === undefined || audit === undefined) return false;
  if (
    resolution.status !== "resolved" ||
    review.audit === undefined ||
    review.issued === undefined ||
    !sameApprovalAudit(review.audit, audit) ||
    !sameApprovalAudit(review.issued, audit)
  ) {
    return false;
  }
  const approved =
    audit.verdict === "allow" && audit.reasonCode === "within_intent";
  const decided =
    approved ||
    (audit.verdict === "deny" &&
      [
        "outside_intent",
        "unsafe_effect",
        "unclear_scope",
        "insufficient_context",
        "review_failed",
        "review_timeout",
      ].includes(audit.reasonCode));
  if (!decided) return false;
  switch (resolution.value ?? "") {
    case "approve_once":
    case "allow-once":
    case "true":
      return approved;
    case "deny_once":
    case "reject-once":
    case "false":
      return !approved;
    default:
      return false;
  }
}
