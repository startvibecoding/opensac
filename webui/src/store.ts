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
  beginTurn,
  rekeyTurn,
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
  ): Promise<{ close(): void }>;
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
  /** The live reverse requests this tab has not answered yet. */
  readonly #liveRequests = new Map<string, CoreDecisionRequest>();
  #stopDecisions: (() => void) | undefined;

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
  }

  /** Releases the live decision listener; the store is unusable afterwards. */
  dispose(): void {
    this.#stopDecisions?.();
    this.#stopDecisions = undefined;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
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
    let sessionId: string;
    try {
      sessionId = await this.#transport.createSession(this.#state.workDir);
    } catch (error) {
      // A refused call means the Core wants a password; the screen swaps the
      // composer for a prompt instead of showing a dead conversation.
      if (isAuthError(error)) {
        this.#commit({ needsPassword: true, error: "" });
        return;
      }
      throw error;
    }
    this.#commit({ sessionId, needsPassword: false, error: "" });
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
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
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
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#liveRequests.clear();
    this.#commit({
      sessionId: "",
      runId: "",
      phase: "idle",
      transcript: emptyTranscript(""),
      queue: [],
      attachments: [],
      draft: "",
      decisions: [],
      error: "",
      needsPassword: false,
    });
    try {
      await this.#transport.openSession(sessionId, this.#state.workDir);
    } catch (error) {
      if (isAuthError(error)) {
        this.#commit({ needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.#commit({ sessionId });
    let turns: DurableTurn[] = [];
    try {
      turns = await this.#transport.transcript(sessionId);
    } catch {
      // A history that cannot be read still leaves a usable conversation: the
      // next prompt starts a new turn on top of the persisted branch.
      turns = [];
    }
    const transcript = withDurableTurns(emptyTranscript(""), turns);
    this.#commit({ transcript, phase: "finished" });
  }

  /** Sets the input draft. */
  setDraft(draft: string): void {
    this.#commit({ draft });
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
    if (this.#state.sessionId === "") {
      await this.open();
      if (this.#state.sessionId === "") return;
    }
    try {
      const prepared = await this.#transport.prepareInput({
        sessionId: this.#state.sessionId,
        ...input,
      });
      this.#commit({
        attachments: [...this.#state.attachments, prepared],
        error: "",
      });
    } catch (error) {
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
    const frames = await this.#transport.replay(
      this.#state.sessionId,
      runId,
      cursor,
    );
    let transcript = foldFrames(runId, frames);
    // A decision is not a run event: the Core parks the run on it instead of
    // publishing it, so the pending set is restored from its own projection.
    // This is what makes a reloaded tab show the same dialog the run is still
    // waiting on — and a resolved one never comes back.
    const restored = await this.#decisionsFromCore(runId);
    for (const decision of restored) {
      transcript = withLiveDecision(transcript, decision);
    }
    this.#commit({
      runId,
      transcript,
      decisions: transcript.pending,
      phase: transcript.finished ? "finished" : this.#state.phase,
    });
  }

  /** Reads the Core's decision projection for one run. */
  async #decisionsFromCore(runId: string): Promise<PendingDecision[]> {
    const { sessionId } = this.#state;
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
    const { sessionId } = this.#state;
    if (sessionId === "") {
      this.#commit({ error: "session is not open" });
      return;
    }
    const runId = `pending-${this.#newId()}`;
    this.#commit({
      runId,
      phase: "running",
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
    // The Core owns the real run id; the pending turn is re-keyed onto it. The
    // staged resources were accepted with this prompt, so they clear only now:
    // a failed prompt keeps them for a retry.
    this.#commit({
      runId: accepted.runId,
      transcript: rekeyTurn(this.#state.transcript, accepted.runId),
      attachments: [],
    });
    this.#subscription?.close();
    this.#subscription = await this.#transport.subscribeRunEvents(
      sessionId,
      accepted.runId,
      (frame) => this.#onFrame(frame),
    );
    await this.#catchUp(sessionId, accepted.runId);
  }

  /**
   * Folds what the Core has already persisted for this run.
   *
   * A run can reach its terminal frame between `session.prompt` returning and
   * this socket's first live frame; without the catch-up the phase would stay
   * `running` and the send queue would never drain. Folding is idempotent
   * (`foldFrame` ignores a sequence the transcript has already applied), so a
   * frame that also arrives live is applied exactly once.
   */
  async #catchUp(sessionId: string, runId: string): Promise<void> {
    if (this.#state.runId !== runId) return;
    let frames: CoreRuntimeEventFrame[] = [];
    try {
      frames = await this.#transport.replay(sessionId, runId);
    } catch {
      // A projection failure must not break the live run: the socket still
      // delivers every frame published from here on.
      return;
    }
    for (const frame of frames) this.#onFrame(frame);
  }

  /** Folds one live frame and drains the queue on the terminal frame. */
  #onFrame(frame: CoreRuntimeEventFrame): void {
    const transcript = foldFrame(this.#state.transcript, frame);
    const finished = frame.terminal || transcript.finished;
    this.#commit({
      transcript,
      decisions: transcript.pending,
      phase: finished ? "finished" : "running",
    });
    if (!finished) return;
    this.#subscription?.close();
    this.#subscription = undefined;
    void this.#drainQueue();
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
    const pending = decisionFromCore(decision);
    this.#commit({
      transcript: withLiveDecision(this.#state.transcript, pending),
      decisions: [...this.#state.decisions, pending],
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
    await this.#answer(requestId, { approved }, () =>
      this.#transport.resolveApproval(
        this.#state.sessionId,
        requestId,
        approved,
      ),
    );
  }

  /** Answers one pending question; the answer is delivered verbatim. */
  async answerQuestion(requestId: string, answer: string): Promise<void> {
    await this.#answer(requestId, { answer }, () =>
      this.#transport.resolveQuestion(this.#state.sessionId, requestId, answer),
    );
  }

  /** Delivers one answer and drops the decision from the visible set. */
  async #answer(
    requestId: string,
    result: unknown,
    resolve: () => Promise<void>,
  ): Promise<void> {
    const live = this.#liveRequests.get(requestId);
    // Optimistic: the dialog closes the moment the answer leaves, so a slow
    // round trip never leaves a stale dialog over a run that already moved on.
    this.#dropDecision(requestId);
    try {
      // The socket answer is fire-and-forget, so a connection that cannot take
      // it falls back to the client-driven path rather than losing the answer.
      if (live !== undefined && this.#transport.respondDecision(live, result)) {
        return;
      }
      await resolve();
    } catch (error) {
      // A decision the Core no longer holds is already gone (another tab
      // answered first, the run ended); a genuine transport failure is reported.
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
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
