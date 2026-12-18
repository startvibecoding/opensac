// The React-free conversation store (W2).
//
// The dependency direction the proposal asks for (§12.2 point 2):
// transport (`core-client.ts`) → this store → the screen components. The store
// owns every mutable fact (session identity, the live run, the folded
// transcript, the send queue, the draft) and notifies subscribers; React reads
// it through `useSyncExternalStore`, so the same store could serve a non-React
// front end unchanged.
//
// It is deliberately transport-shaped rather than Runtime-shaped: the Core
// protocol is the only thing it knows, which is what keeps the WebUI a
// projection.

import type {
  CoreApprovalReview,
  CoreClient,
  CoreDecision,
  CoreDecisionRequest,
  CorePreparedInput,
  RunSubscription,
} from "./core-client.ts";
import { eventTypeOf } from "./core-client.ts";
import {
  emptyTranscript,
  foldFrame,
  foldFrames,
  withDurableTurns,
  withLiveDecision,
  withPendingDecisions,
  beginTurn,
  rekeyTurn,
  restorePendingDecision,
  withoutDecision,
  type DurableTurn,
  type PendingDecision,
  type Transcript,
  type TranscriptRow,
} from "./transcript.ts";
import type { CoreRuntimeEventFrame } from "../../sdk/events/mod.ts";

/** The lifecycle of one run as the screen sees it. */
export type RunPhase = "idle" | "running" | "finished";

/** Everything the conversation screen renders. */
export interface ConversationState {
  /** The Core session this conversation belongs to. */
  sessionId: string;
  /** The run currently streaming, when one is active. */
  runId: string;
  phase: RunPhase;
  transcript: Transcript;
  /** Prompts queued while a run is active. */
  queue: string[];
  /** Staged input resources that will travel with the next prompt. */
  attachments: CorePreparedInput[];
  /** The input draft. */
  draft: string;
  /** The work directory the session was created for. */
  workDir: string;
  /** Last error, surfaced as a system row. */
  error: string;
  /**
   * True once the Core has refused a call for want of credentials.
   *
   * A 401 is a prompt, not a failure: the page opens without a password and
   * learns it needs one from the first refused call. The password itself never
   * enters this state — it lives in the transport's memory only.
   */
  needsPassword: boolean;
  /**
   * Decisions the run is waiting on, in request order.
   *
   * Both sources converge here: a live reverse request from the Core, and the
   * Core's decision projection (which is what restores a dialog after a reload
   * or a reconnect). The screen renders this list and nothing else.
   */
  decisions: PendingDecision[];
  /** Background AI approval reviews currently in flight. */
  approvalReviews: CoreApprovalReview[];
}

/** The store's transport surface (a `CoreClient` satisfies it). */
export interface ConversationTransport {
  clientId: string;
  createSession(workDir: string): Promise<string>;
  /** Binds one persisted session as the resident Core session. */
  openSession(sessionId: string, workDir?: string): Promise<void>;
  /** Projects one session's durable conversation turns. */
  transcript(sessionId: string): Promise<DurableTurn[]>;
  prompt(
    sessionId: string,
    text: string,
    preparedInputs?: CorePreparedInput[],
  ): Promise<{ runId: string }>;
  /** Stages one file as a Runtime input resource before the next prompt. */
  prepareInput(input: {
    sessionId: string;
    name: string;
    mediaType: string;
    contentBase64: string;
  }): Promise<CorePreparedInput>;
  cancelRun(sessionId: string, runId: string): Promise<void>;
  replay(
    sessionId: string,
    runId: string,
    cursor?: number,
  ): Promise<CoreRuntimeEventFrame[]>;
  subscribeRunEvents(
    sessionId: string,
    runId: string,
    listener: (frame: CoreRuntimeEventFrame) => void,
    cursor?: number,
  ): Promise<RunSubscription>;
  /** The Core's projection of the decisions still waiting on a human. */
  listDecisions(sessionId: string, runId: string): Promise<CoreDecision[]>;
  /**
   * Answers one live reverse request over the socket that delivered it.
   * Returns false when the transport could not deliver it.
   */
  respondDecision(request: CoreDecisionRequest, result: unknown): boolean;
  /** Answers one pending approval without holding the live request. */
  resolveApproval(
    sessionId: string,
    requestId: string,
    approved: boolean,
  ): Promise<void>;
  /** Answers one pending question without holding the live request. */
  resolveQuestion(
    sessionId: string,
    requestId: string,
    answer: string,
  ): Promise<void>;
  /**
   * Registers the live reverse-request listener. It is wired once for the
   * client's lifetime: a decision can arrive on any run, and a parked run must
   * never wait for a listener that was attached too late.
   */
  onDecisionRequest(
    listener: (request: CoreDecisionRequest) => void,
  ): () => void;
  /** Subscribes to background AI approval review state notifications. */
  onApprovalReview?(listener: (review: CoreApprovalReview) => void): () => void;
  /** Takes over one background AI approval review for manual answer. */
  takeOverApprovalReview?(sessionId: string, requestId: string): Promise<void>;
  /** Hands a freshly entered password to the transport, in memory only. */
  setPassword(password: string): void;
}

/** Options for {@link ConversationStore}. */
export interface ConversationStoreOptions {
  transport: ConversationTransport;
  workDir: string;
  /** Injected id generator for deterministic tests. */
  newId?: () => string;
}

/**
 * Owns one conversation: session creation, prompt submission, the live event
 * subscription, replay of history, and the send queue.
 */
export class ConversationStore {
  readonly #transport: ConversationTransport;
  readonly #newId: () => string;
  readonly #listeners = new Set<() => void>();
  #subscription: RunSubscription | undefined;
  #state: ConversationState;
  #snapshot: ConversationState;
  /** Incremented whenever the conversation changes identity or is disposed. */
  #sessionEpoch = 0;
  /** In-flight session creation for the current epoch. */
  #openPromise: { epoch: number; promise: Promise<void> } | undefined;
  /** In-flight resume for the current epoch; sends wait for it. */
  #resumePromise: Promise<void> | undefined;
  /** Live frames are buffered until the catch-up replay has been folded. */
  #catchingUp = false;
  #liveFrames: CoreRuntimeEventFrame[] = [];
  #reconcilingDecisions = false;
  #reconnecting = false;
  #reconnectAttempts = 0;
  #reconnectPending:
    | { epoch: number; sessionId: string; runId: string; reason: string }
    | undefined;
  /** The live reverse requests this tab has not answered yet. */
  readonly #liveRequests = new Map<string, CoreDecisionRequest>();
  /** Decisions answered locally; a late projection must not revive them. */
  readonly #answeredDecisions = new Set<string>();
  #stopDecisions: (() => void) | undefined;
  #stopApprovalReviews: (() => void) | undefined;

  constructor(options: ConversationStoreOptions) {
    this.#transport = options.transport;
    this.#newId = options.newId ?? defaultId;
    this.#state = {
      sessionId: "",
      runId: "",
      phase: "idle",
      transcript: emptyTranscript(""),
      queue: [],
      attachments: [],
      draft: "",
      workDir: options.workDir,
      error: "",
      needsPassword: false,
      decisions: [],
      approvalReviews: [],
    };
    // React reads an immutable snapshot; a new object per change is what makes
    // `useSyncExternalStore` re-render exactly when something changed.
    this.#snapshot = this.#state;
    // One listener for the client's lifetime. A decision can arrive before any
    // run of this tab exists, and a parked run must never wait for a listener
    // that is attached only when a run starts.
    this.#stopDecisions = this.#transport.onDecisionRequest((request) =>
      this.#onDecisionRequest(request),
    );
    this.#stopApprovalReviews = this.#transport.onApprovalReview?.((review) =>
      this.#onApprovalReview(review),
    );
  }

  /** Releases the live decision listener; the store is unusable afterwards. */
  dispose(): void {
    this.#sessionEpoch += 1;
    this.#stopDecisions?.();
    this.#stopDecisions = undefined;
    this.#stopApprovalReviews?.();
    this.#stopApprovalReviews = undefined;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
    this.#answeredDecisions.clear();
    this.#liveFrames = [];
    this.#catchingUp = false;
    this.#reconnectAttempts = 0;
    this.#reconnectPending = undefined;
  }

  /** The current immutable snapshot. */
  getState(): ConversationState {
    return this.#snapshot;
  }

  /** Subscribes to changes; returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Creates the Core session, loading any persisted history for it. */
  async open(): Promise<void> {
    if (this.#state.sessionId !== "") return;
    const epoch = this.#sessionEpoch;
    if (this.#openPromise?.epoch === epoch) {
      await this.#openPromise.promise;
      return;
    }
    const promise = this.#openSession(epoch);
    this.#openPromise = { epoch, promise };
    try {
      await promise;
    } finally {
      if (this.#openPromise?.promise === promise) {
        this.#openPromise = undefined;
      }
    }
  }

  async #openSession(epoch: number): Promise<void> {
    let sessionId: string;
    try {
      sessionId = await this.#transport.createSession(this.#state.workDir);
    } catch (error) {
      if (epoch !== this.#sessionEpoch) return;
      // A refused call means the Core wants a password; the screen swaps the
      // composer for a prompt instead of showing a dead conversation.
      if (isAuthError(error)) {
        this.#commit({ needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (epoch !== this.#sessionEpoch || this.#state.sessionId !== "") return;
    this.#commit({ sessionId, needsPassword: false, error: "" });
  }

  /** Waits for an in-flight resume, then ensures the store has a session. */
  async #ensureSession(): Promise<boolean> {
    if (this.#state.sessionId !== "") return true;
    const pendingResume = this.#resumePromise;
    if (pendingResume !== undefined) {
      await pendingResume;
      return this.#state.sessionId !== "";
    }
    await this.open();
    return this.#state.sessionId !== "";
  }

  /**
   * Starts a brand-new conversation and lets the Core mint its identity.
   *
   * The current conversation is released first (its live subscription closed,
   * its queue and decisions dropped): "new session" in the sidebar must leave
   * nothing of the previous one behind, and the Core mints the persisted
   * identity when the first prompt of the new conversation is accepted.
   */
  async startNew(workDir?: string): Promise<void> {
    this.#sessionEpoch += 1;
    this.#openPromise = undefined;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
    this.#answeredDecisions.clear();
    this.#liveFrames = [];
    this.#catchingUp = false;
    this.#reconnectAttempts = 0;
    this.#reconnectPending = undefined;
    const nextWorkDir = (workDir ?? "").trim();
    this.#commit({
      sessionId: "",
      runId: "",
      phase: "idle",
      transcript: emptyTranscript(""),
      queue: [],
      attachments: [],
      draft: "",
      decisions: [],
      approvalReviews: [],
      ...(nextWorkDir === "" ? {} : { workDir: nextWorkDir }),
      error: "",
      needsPassword: false,
    });
    await this.open();
  }

  /**
   * Retries the session with a freshly entered password.
   *
   * The password goes straight to the transport and is not kept here: this
   * store owns conversation state, not credentials. A wrong password comes back
   * as another 401 and leaves the prompt in place.
   */
  async signIn(password: string): Promise<void> {
    this.#transport.setPassword(password);
    await this.open();
  }

  /**
   * Adopts one persisted session and reprints its durable conversation.
   *
   * Switching sessions is the same operation for a fresh and a used session: the
   * Core binds the identity (`session.open`), then the persisted branch is folded
   * through the ordinary row model, so a resumed session renders exactly like a
   * live one. The live subscription of the previous session is closed first — a
   * run belongs to its session, and this tab now shows another.
   */
  async resume(sessionId: string): Promise<void> {
    const epoch = ++this.#sessionEpoch;
    this.#openPromise = undefined;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
    this.#answeredDecisions.clear();
    this.#liveFrames = [];
    this.#catchingUp = false;
    this.#reconnectAttempts = 0;
    this.#reconnectPending = undefined;
    const workDir = this.#state.workDir;
    this.#commit({
      sessionId: "",
      runId: "",
      phase: "idle",
      transcript: emptyTranscript(""),
      queue: [],
      attachments: [],
      draft: "",
      decisions: [],
      approvalReviews: [],
      error: "",
      needsPassword: false,
    });
    const task = this.#loadResumedSession(sessionId, workDir, epoch);
    this.#resumePromise = task;
    try {
      await task;
    } finally {
      if (this.#resumePromise === task) this.#resumePromise = undefined;
    }
  }

  async #loadResumedSession(
    sessionId: string,
    workDir: string,
    epoch: number,
  ): Promise<void> {
    try {
      await this.#transport.openSession(sessionId, workDir);
    } catch (error) {
      if (epoch !== this.#sessionEpoch) return;
      if (isAuthError(error)) {
        this.#commit({ needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (epoch !== this.#sessionEpoch) return;
    this.#commit({ sessionId });
    let turns: DurableTurn[] = [];
    try {
      turns = await this.#transport.transcript(sessionId);
    } catch {
      // A history that cannot be read still leaves a usable conversation: the
      // next prompt starts a new turn on top of the persisted branch.
      turns = [];
    }
    if (epoch !== this.#sessionEpoch) return;
    const transcript = withDurableTurns(emptyTranscript(""), turns);
    this.#commit({ transcript, phase: "finished" });
  }

  /** Sets the input draft. */
  setDraft(draft: string): void {
    this.#commit({ draft });
  }

  /** Projects one background AI approval review state notification. */
  #onApprovalReview(review: CoreApprovalReview): void {
    if (review.requestId === "") return;
    const state = this.#state;
    if (
      review.sessionId !== "" &&
      state.sessionId !== "" &&
      review.sessionId !== state.sessionId
    ) {
      return;
    }
    if (
      review.runId !== "" &&
      state.runId !== "" &&
      review.runId !== state.runId
    ) {
      return;
    }
    const rest = state.approvalReviews.filter(
      (entry) => entry.requestId !== review.requestId,
    );
    this.#commit({
      approvalReviews: review.state === "reviewing" ? [...rest, review] : rest,
    });
  }

  /** Takes over one background AI approval review for manual answering. */
  async takeOverApprovalReview(requestId: string): Promise<void> {
    const review = this.#state.approvalReviews.find(
      (entry) => entry.requestId === requestId,
    );
    if (review === undefined || this.#state.sessionId === "") return;
    const takeOver = this.#transport.takeOverApprovalReview;
    if (takeOver === undefined) return;
    try {
      await takeOver.call(this.#transport, this.#state.sessionId, requestId);
      this.#commit({
        approvalReviews: this.#state.approvalReviews.filter(
          (entry) => entry.requestId !== requestId,
        ),
      });
    } catch (error) {
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Stages one browser file as a Runtime input resource.
   *
   * The store only forwards the name, media type, and bytes. The Core
   * materializes the resource and returns the opaque reference the next prompt
   * carries; the browser never learns a storage path or builds provider
   * content.
   */
  async attach(input: {
    name: string;
    mediaType: string;
    contentBase64: string;
  }): Promise<void> {
    if (this.#state.phase === "running") return;
    const epoch = this.#sessionEpoch;
    if (!(await this.#ensureSession())) return;
    if (epoch !== this.#sessionEpoch) return;
    const sessionId = this.#state.sessionId;
    try {
      const prepared = await this.#transport.prepareInput({
        sessionId,
        ...input,
      });
      if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
        return;
      }
      this.#commit({
        attachments: [...this.#state.attachments, prepared],
        error: "",
      });
    } catch (error) {
      if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
        return;
      }
      if (isAuthError(error)) {
        this.#commit({ needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Removes one staged input resource before the prompt is sent. */
  removeAttachment(resourceId: string): void {
    this.#commit({
      attachments: this.#state.attachments.filter(
        (attachment) => attachment.resourceId !== resourceId,
      ),
    });
  }

  /**
   * Sends one prompt. While a run is active the prompt is queued, and queued
   * prompts are submitted as soon as the active run reaches a terminal frame.
   */
  async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === "") return;
    if (this.#state.phase === "running") {
      this.#commit({ queue: [...this.#state.queue, trimmed], draft: "" });
      return;
    }
    const epoch = this.#sessionEpoch;
    if (!(await this.#ensureSession())) return;
    if (epoch !== this.#sessionEpoch) return;
    this.#commit({ draft: "" });
    await this.#startRun(trimmed, [...this.#state.attachments]);
  }

  /** Cancels the active run. */
  async cancel(): Promise<void> {
    const { sessionId, runId } = this.#state;
    if (sessionId === "" || runId === "") return;
    await this.#transport.cancelRun(sessionId, runId);
  }

  /** Loads one run's persisted history into the transcript. */
  async loadRun(runId: string, cursor = 0): Promise<void> {
    const epoch = this.#sessionEpoch;
    const sessionId = this.#state.sessionId;
    if (sessionId === "" || runId === "") return;
    const frames = await this.#transport.replay(sessionId, runId, cursor);
    if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
      return;
    }
    let transcript = foldFrames(runId, frames);
    // A decision is not a run event: the Core parks the run on it instead of
    // publishing it, so the pending set is restored from its own projection.
    // This is what makes a reloaded tab show the same dialog the run is still
    // waiting on — and a resolved one never comes back.
    const restored = await this.#decisionsFromCore(sessionId, runId);
    if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
      return;
    }
    transcript = withPendingDecisions(transcript, restored);
    this.#commit({
      runId,
      transcript,
      decisions: transcript.pending,
      phase: transcript.finished ? "finished" : this.#state.phase,
    });
  }

  /** Reads the Core's decision projection for one run. */
  async #decisionsFromCore(
    sessionId: string,
    runId: string,
  ): Promise<PendingDecision[]> {
    if (sessionId === "" || runId === "") return [];
    try {
      const decisions = await this.#transport.listDecisions(sessionId, runId);
      return decisions.map(decisionFromCore);
    } catch {
      // A projection failure must not break history loading: the transcript is
      // still correct, only a pending dialog would be missing.
      return [];
    }
  }

  /** Starts one run and subscribes to its live events. */
  async #startRun(
    text: string,
    preparedInputs: CorePreparedInput[] = [],
  ): Promise<void> {
    const epoch = this.#sessionEpoch;
    const { sessionId } = this.#state;
    if (sessionId === "") {
      this.#commit({ error: "session is not open" });
      return;
    }
    const runId = `pending-${this.#newId()}`;
    this.#commit({
      runId,
      phase: "running",
      error: "",
      // The turn starts on top of whatever is on screen, so a resumed session
      // keeps the history the user just reopened.
      transcript: beginTurn(
        this.#state.transcript,
        runId,
        text,
        `user-${runId}`,
      ),
    });
    let accepted: { runId: string };
    try {
      accepted = await this.#transport.prompt(sessionId, text, preparedInputs);
    } catch (err) {
      if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
        return;
      }
      if (isAuthError(err)) {
        this.#commit({ needsPassword: true, phase: "idle", error: "" });
        return;
      }
      this.#commit({
        phase: "finished",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
      return;
    }
    // The Core owns the real run id; the pending turn is re-keyed onto it. The
    // staged resources were accepted with this prompt, so they clear only now:
    // a failed prompt keeps them for a retry.
    this.#commit({
      runId: accepted.runId,
      transcript: rekeyTurn(this.#state.transcript, accepted.runId),
      attachments: [],
      error: "",
    });
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#catchingUp = true;
    this.#liveFrames = [];
    let subscription: RunSubscription;
    try {
      subscription = await this.#transport.subscribeRunEvents(
        sessionId,
        accepted.runId,
        (frame) => this.#onLiveFrame(epoch, accepted.runId, frame),
      );
    } catch (err) {
      if (
        epoch !== this.#sessionEpoch ||
        this.#state.runId !== accepted.runId
      ) {
        return;
      }
      this.#catchingUp = false;
      this.#liveFrames = [];
      this.#commit({
        phase: "finished",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (epoch !== this.#sessionEpoch || this.#state.runId !== accepted.runId) {
      subscription.close();
      this.#catchingUp = false;
      this.#liveFrames = [];
      return;
    }
    this.#subscription = subscription;
    this.#reconnectAttempts = 0;
    subscription.onClose?.((reason) =>
      this.#onSubscriptionClosed(epoch, sessionId, accepted.runId, reason),
    );
    await this.#catchUp(epoch, sessionId, accepted.runId);
  }

  /** Reports whether a session/run is still the one this store displays. */
  #isCurrentRun(epoch: number, runId: string): boolean {
    return epoch === this.#sessionEpoch && this.#state.runId === runId;
  }

  /** Buffers a live frame until the catch-up replay has been folded. */
  #onLiveFrame(
    epoch: number,
    runId: string,
    frame: CoreRuntimeEventFrame,
  ): void {
    if (!this.#isCurrentRun(epoch, runId)) return;
    if (this.#catchingUp) {
      this.#liveFrames.push(frame);
      return;
    }
    this.#onFrame(frame);
  }

  /** Reports whether the current conversation has finished its run. */
  #isFinished(): boolean {
    return this.#state.phase === "finished";
  }

  /** Reconnects the event socket after an unexpected close. */
  #onSubscriptionClosed(
    epoch: number,
    sessionId: string,
    runId: string,
    reason: string,
  ): void {
    if (!this.#isCurrentRun(epoch, runId) || this.#state.phase === "finished") {
      return;
    }
    if (this.#reconnecting) {
      this.#reconnectPending = { epoch, sessionId, runId, reason };
      return;
    }
    void this.#reconnectSubscription(epoch, sessionId, runId, reason);
  }

  async #reconnectSubscription(
    epoch: number,
    sessionId: string,
    runId: string,
    reason: string,
  ): Promise<void> {
    this.#reconnecting = true;
    try {
      for (;;) {
        const attempt = ++this.#reconnectAttempts;
        if (attempt > 3) {
          if (this.#isCurrentRun(epoch, runId)) {
            this.#catchingUp = false;
            this.#liveFrames = [];
            this.#commit({
              phase: "finished",
              error: `event stream lost: ${reason}`,
            });
          }
          return;
        }
        await wait(300 * attempt);
        if (!this.#isCurrentRun(epoch, runId)) return;
        if (this.#state.phase === "finished") return;
        this.#catchingUp = true;
        this.#liveFrames = [];
        let subscription: RunSubscription;
        try {
          subscription = await this.#transport.subscribeRunEvents(
            sessionId,
            runId,
            (frame) => this.#onLiveFrame(epoch, runId, frame),
          );
        } catch {
          this.#catchingUp = false;
          this.#liveFrames = [];
          continue;
        }
        if (!this.#isCurrentRun(epoch, runId)) {
          subscription.close();
          this.#catchingUp = false;
          this.#liveFrames = [];
          return;
        }
        const previous = this.#subscription;
        this.#subscription = subscription;
        previous?.close();
        subscription.onClose?.((nextReason) =>
          this.#onSubscriptionClosed(epoch, sessionId, runId, nextReason),
        );
        await this.#catchUp(epoch, sessionId, runId);
        if (!this.#isFinished()) {
          this.#reconnectAttempts = 0;
        }
        return;
      }
    } finally {
      this.#reconnecting = false;
      const pending = this.#reconnectPending;
      this.#reconnectPending = undefined;
      if (
        pending !== undefined &&
        this.#isCurrentRun(pending.epoch, pending.runId)
      ) {
        this.#onSubscriptionClosed(
          pending.epoch,
          pending.sessionId,
          pending.runId,
          pending.reason,
        );
      }
    }
  }

  /**
   * Folds what the Core has already persisted for this run.
   *
   * A run can reach its terminal frame between `session.prompt` returning and
   * this socket's first live frame; without the catch-up the phase would stay
   * `running` and the send queue would never drain. Live frames that arrive
   * while the replay is in flight are buffered and merged by sequence so an
   * earlier replay frame is never discarded by a later live frame.
   */
  async #catchUp(
    epoch: number,
    sessionId: string,
    runId: string,
  ): Promise<void> {
    let frames: CoreRuntimeEventFrame[] = [];
    if (this.#isCurrentRun(epoch, runId)) {
      try {
        frames = await this.#transport.replay(sessionId, runId);
      } catch {
        // A projection failure must not break the live run: the socket still
        // delivers every frame published from here on.
        frames = [];
      }
    }
    if (!this.#isCurrentRun(epoch, runId)) {
      this.#catchingUp = false;
      this.#liveFrames = [];
      return;
    }
    const buffered = this.#liveFrames;
    this.#liveFrames = [];
    this.#catchingUp = false;
    const bySequence = new Map<number, CoreRuntimeEventFrame>();
    for (const frame of [...frames, ...buffered]) {
      if (frame.runId !== runId) continue;
      if (!bySequence.has(frame.sequence))
        bySequence.set(frame.sequence, frame);
    }
    const ordered = [...bySequence.values()].sort(
      (left, right) => left.sequence - right.sequence,
    );
    for (const frame of ordered) {
      if (!this.#isCurrentRun(epoch, runId)) break;
      this.#onFrame(frame);
      if (frame.terminal) break;
    }
  }

  /** Folds one live frame and drains the queue on the terminal frame. */
  #onFrame(frame: CoreRuntimeEventFrame): void {
    if (frame.runId !== this.#state.runId) return;
    let transcript = foldFrame(this.#state.transcript, frame);
    const finished = frame.terminal || transcript.finished;
    if (finished && transcript.pending.length > 0) {
      // A run that reached its terminal event cannot still be parked on a
      // decision; clear any dialog whose response never arrived as an event.
      transcript = withPendingDecisions(transcript, []);
    }
    if (finished) this.#answeredDecisions.clear();
    this.#commit({
      transcript,
      decisions: transcript.pending,
      phase: finished ? "finished" : "running",
    });
    if (!finished) {
      if (transcript.pending.length > 0) {
        const epoch = this.#sessionEpoch;
        const sessionId = this.#state.sessionId;
        const runId = this.#state.runId;
        void this.#reconcileDecisions(epoch, sessionId, runId);
      }
      return;
    }
    this.#subscription?.close();
    this.#subscription = undefined;
    void this.#drainQueue();
  }

  /** Reconciles pending dialogs with the Runtime's own decision projection. */
  async #reconcileDecisions(
    epoch: number,
    sessionId: string,
    runId: string,
  ): Promise<void> {
    if (this.#reconcilingDecisions || sessionId === "" || runId === "") {
      return;
    }
    this.#reconcilingDecisions = true;
    try {
      let decisions: CoreDecision[];
      try {
        decisions = await this.#transport.listDecisions(sessionId, runId);
      } catch {
        return;
      }
      if (!this.#isCurrentRun(epoch, runId)) return;
      const transcript = withPendingDecisions(
        this.#state.transcript,
        decisions
          .filter(
            (decision) => !this.#answeredDecisions.has(decision.requestId),
          )
          .map(decisionFromCore),
      );
      this.#commit({ transcript, decisions: transcript.pending });
    } finally {
      this.#reconcilingDecisions = false;
    }
  }

  /**
   * Handles one live reverse request.
   *
   * The request is remembered so the answer can be written back on the socket
   * that delivered it; the Core is waiting on exactly that response. A request
   * for another run is ignored — this tab renders one conversation.
   */
  #onDecisionRequest(request: CoreDecisionRequest): void {
    const decision = request.params;
    if (decision.requestId === "") return;
    if (decision.runId !== "" && decision.runId !== this.#state.runId) return;
    if (
      this.#state.decisions.some(
        (entry) => entry.requestId === decision.requestId,
      )
    ) {
      // Already known (the projection restored it, or a duplicate arrived):
      // remember the live handle so the answer can still be delivered.
      this.#liveRequests.set(decision.requestId, request);
      return;
    }
    this.#liveRequests.set(decision.requestId, request);
    const pending = { ...decisionFromCore(decision), live: true };
    this.#commit({
      transcript: withLiveDecision(this.#state.transcript, pending),
      decisions: [...this.#state.decisions, pending],
      approvalReviews: this.#state.approvalReviews.filter(
        (review) => review.requestId !== decision.requestId,
      ),
    });
  }

  /**
   * Answers one pending approval.
   *
   * The live reverse request is answered on the socket that asked for it — the
   * Core is parked on exactly that response, and its run loop then commits the
   * answer. A decision this tab never saw live (a restored dialog) is answered
   * through the Core's client-driven resolution instead. Exactly one of the two
   * paths runs: answering the same decision twice would make the second answer
   * a rejection.
   */
  async answerApproval(requestId: string, approved: boolean): Promise<void> {
    const epoch = this.#sessionEpoch;
    const sessionId = this.#state.sessionId;
    await this.#answer(epoch, sessionId, requestId, { approved }, () =>
      this.#transport.resolveApproval(sessionId, requestId, approved),
    );
  }

  /** Answers one pending question; the answer is delivered verbatim. */
  async answerQuestion(requestId: string, answer: string): Promise<void> {
    const epoch = this.#sessionEpoch;
    const sessionId = this.#state.sessionId;
    await this.#answer(epoch, sessionId, requestId, { answer }, () =>
      this.#transport.resolveQuestion(sessionId, requestId, answer),
    );
  }

  /** Delivers one answer and drops the decision from the visible set. */
  async #answer(
    epoch: number,
    sessionId: string,
    requestId: string,
    result: unknown,
    resolve: () => Promise<void>,
  ): Promise<void> {
    const live = this.#liveRequests.get(requestId);
    const decision = this.#state.decisions.find(
      (entry) => entry.requestId === requestId,
    );
    // Optimistic: the dialog closes the moment the answer leaves, so a slow
    // round trip never leaves a stale dialog over a run that already moved on.
    this.#answeredDecisions.add(requestId);
    this.#dropDecision(requestId);
    try {
      // The socket answer is fire-and-forget, so a connection that cannot take
      // it falls back to the client-driven path rather than losing the answer.
      if (live !== undefined && this.#transport.respondDecision(live, result)) {
        return;
      }
      await resolve();
    } catch (error) {
      if (epoch !== this.#sessionEpoch || sessionId !== this.#state.sessionId) {
        return;
      }
      // The answer did not leave: restore the dialog so the user can retry,
      // unless the run/decision already moved on.
      this.#answeredDecisions.delete(requestId);
      const message = error instanceof Error ? error.message : String(error);
      if (
        decision !== undefined &&
        !this.#state.decisions.some((entry) => entry.requestId === requestId)
      ) {
        const transcript = restorePendingDecision(
          this.#state.transcript,
          decision,
        );
        this.#commit({
          transcript,
          decisions: transcript.pending,
          error: message,
        });
        void this.#reconcileDecisions(epoch, sessionId, this.#state.runId);
        return;
      }
      this.#commit({ error: message });
      void this.#reconcileDecisions(epoch, sessionId, this.#state.runId);
    } finally {
      this.#liveRequests.delete(requestId);
    }
  }

  /** Removes one decision from the transcript and the visible set. */
  #dropDecision(requestId: string): void {
    const transcript = withoutDecision(this.#state.transcript, requestId);
    this.#commit({
      transcript,
      decisions: transcript.pending,
    });
  }

  /** Submits the next queued prompt, if any. */
  async #drainQueue(): Promise<void> {
    const [next, ...rest] = this.#state.queue;
    if (next === undefined) return;
    this.#commit({ queue: rest });
    await this.#startRun(next);
  }

  /** Applies a patch and notifies subscribers. */
  #commit(patch: Partial<ConversationState>): void {
    this.#state = { ...this.#state, ...patch };
    this.#snapshot = this.#state;
    for (const listener of this.#listeners) listener();
  }
}

/** Wraps a `CoreClient` in the store's transport shape. */
export function transportFromClient(client: CoreClient): ConversationTransport {
  return {
    clientId: client.clientId,
    createSession: (workDir) => client.createSession(workDir),
    openSession: (sessionId, workDir) => client.openSession(sessionId, workDir),
    transcript: (sessionId) => client.transcript(sessionId),
    prompt: (sessionId, text, preparedInputs) =>
      client.prompt(sessionId, text, preparedInputs),
    prepareInput: (input) => client.prepareInput(input),
    cancelRun: async (sessionId, runId) => {
      await client.call("run.cancel", { sessionId, runId });
    },
    replay: (sessionId, runId, cursor) =>
      client.replay(sessionId, runId, cursor),
    subscribeRunEvents: async (sessionId, runId, listener, cursor) =>
      await client.subscribeRunEvents(sessionId, runId, listener, cursor),
    listDecisions: (sessionId, runId) => client.listDecisions(sessionId, runId),
    respondDecision: (request, result) =>
      client.respondDecision(request, result),
    resolveApproval: (sessionId, requestId, approved) =>
      client.resolveApproval(sessionId, requestId, approved),
    resolveQuestion: (sessionId, requestId, answer) =>
      client.resolveQuestion(sessionId, requestId, answer),
    onDecisionRequest: (listener) => client.onDecisionRequest(listener),
    onApprovalReview: (listener) => client.onApprovalReview(listener),
    takeOverApprovalReview: (sessionId, requestId) =>
      client.takeOverApprovalReview(sessionId, requestId),
    setPassword: (password) => client.setPassword(password),
  };
}

/** Reports whether one failure is the Core refusing a call for credentials. */
function isAuthError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "CoreClientAuthError" ||
      /HTTP (?:401|403)\b/.test(error.message))
  );
}

/** Projects one Core decision as the transcript's pending decision. */
function decisionFromCore(decision: CoreDecision): PendingDecision {
  const payload = decision.payload;
  // The deadline arrives either as the projection's own field or inside the
  // request body the live reverse request carried; both are the Runtime's
  // value, and the front end only renders it.
  const expiresAt =
    stringField(decision.expiresAt) ?? stringField(payload.expiresAt);
  if (decision.kind === "question") {
    return {
      requestId: decision.requestId,
      kind: "question",
      question:
        stringField(payload.questionText) ?? stringField(payload.question),
      options: stringArrayField(payload.questionOptions ?? payload.options),
      context:
        stringField(payload.questionContext) ?? stringField(payload.context),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      live: false,
    };
  }
  return {
    requestId: decision.requestId,
    kind: "approval",
    toolName:
      stringField(payload.approvalTool) ?? stringField(payload.toolName),
    toolArgs: recordField(payload.approvalArgs ?? payload.toolArgs),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    live: false,
  };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function stringArrayField(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter(
    (entry): entry is string => typeof entry === "string",
  );
  return entries.length > 0 ? entries : undefined;
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/** The rows of a transcript, for the screen. */
export function visibleRows(state: ConversationState): TranscriptRow[] {
  return state.transcript.rows;
}

/** The canonical event type of one frame, when it carries an Agent event. */
export function frameEventType(
  frame: CoreRuntimeEventFrame,
): number | undefined {
  return eventTypeOf(frame);
}

function defaultId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
