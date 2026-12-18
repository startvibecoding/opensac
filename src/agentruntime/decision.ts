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
  deadline: Date;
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
  #reviewCancels = new Map<string, () => void>();
  #takenOver = new Set<string>();

  /**
   * Installs the in-flight reviewer's cancellation hook so a user take-over
   * stops the reviewer before opening manual approval.
   */
  setApprovalReviewCancel(id: string, cancel: () => void): void {
    if (id === "" || !this.#pending.has(id)) return;
    this.#reviewCancels.set(id, cancel);
  }

  clearApprovalReviewCancel(id: string): void {
    this.#reviewCancels.delete(id);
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
    if (
      request.target !== undefined &&
      Date.now() >= request.target.deadline.getTime()
    ) {
      return false;
    }
    const cancel = this.#reviewCancels.get(id);
    if (cancel === undefined) return false;
    this.#takenOver.add(id);
    this.#reviewCancels.delete(id);
    try {
      cancel();
    } catch {
      // The reviewer is best-effort to stop; eligibility is already revoked.
    }
    return true;
  }

  /** Reports whether one pending approval was taken over by the user. */
  wasTakenOverApprovalReview(id: string): boolean {
    return this.#takenOver.has(id);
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
      resolution.review !== undefined &&
      request.target !== undefined &&
      Date.now() >= request.target.deadline.getTime()
    ) {
      throw new Error(`approval review is no longer active: ${resolution.id}`);
    }
    if (this.#resolving.has(resolution.id)) {
      throw new Error(
        `decision resolution is already in progress: ${resolution.id}`,
      );
    }
    const resolver = this.#resolvers.get(resolution.id);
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
    this.#reviewCancels.delete(resolution.id);
    this.#takenOver.delete(resolution.id);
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
      const cancelReview = this.#reviewCancels.get(id);
      if (cancelReview !== undefined) {
        this.#reviewCancels.delete(id);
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
        this.#reviewCancels.delete(request.id);
        this.#takenOver.delete(request.id);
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
