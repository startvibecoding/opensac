// The WebUI's Core client: plain `fetch` plus one WebSocket, no framework and
// no `src/` import.
//
// Two rules this module exists to enforce:
//
//   1. **One explicit identity on every channel.** The Core derives a client id
//      per connection when the caller sends none, so a browser that subscribes
//      over JSON-RPC and then upgrades a WebSocket would be counted as two
//      clients and trip the dispatcher's duplicate-subscription guard
//      (proposal §12.3 finding 3). Every request here carries the same
//      `x-opensac-client-id`, so RPC and event socket are one client.
//   2. **The event vocabulary comes from `sdk/events`.** No event number is
//      written by hand anywhere in this tree (finding 1).
//
// The wire contract is the Core JSON-RPC surface in
// `src/core/runtime_protocol.ts`; this module only projects it.

import {
  type CoreRuntimeEventFrame,
  type EventType,
} from "../../sdk/events/mod.ts";

/** The header the Core reads to attribute a client across channels. */
export const CORE_CLIENT_ID_HEADER = "x-opensac-client-id";

/**
 * The WebSocket subprotocol prefix that carries the same identity on the
 * `/events` upgrade. A browser cannot set request headers on a WebSocket, so
 * the identity travels as an offered subprotocol and the Core reads it back
 * (proposal §12.3 finding 3).
 */
export const CORE_CLIENT_ID_SUBPROTOCOL_PREFIX = "opensac-client-id.";

/**
 * The query parameter that carries a one-time WebSocket ticket.
 *
 * A browser cannot set an Authorization header on a WebSocket upgrade, and a
 * password must never travel in a URL, so the page exchanges its password once
 * over `/rpc` for a single-use ticket and presents that on the upgrade
 * (proposal §12.3 finding 2).
 */
export const CORE_TICKET_PARAM = "ticket";

/** The Core method that mints one ticket for the calling client. */
export const CORE_TICKET_METHOD = "core.ticket";

/** What `core.ticket` returns: the token and the policy it was minted under. */
export interface CoreTicket {
  ticket: string;
  clientId: string;
  expiresAt: number;
  ttlMs: number;
}

/**
 * The reverse-request methods the Core issues when a run needs a human.
 *
 * They are the Core protocol's own names, re-declared here because the WebUI
 * must not import `src/`: the vocabulary is projected, not shared code.
 */
export const CORE_APPROVAL_REQUEST_METHOD = "approval.request";
export const CORE_QUESTION_REQUEST_METHOD = "question.request";
/** One-way Core push for background AI approval review state. */
export const CORE_APPROVAL_REVIEW_NOTIFICATION = "approval.review";

/** One live background AI approval review state pushed by the Core. */
export interface CoreApprovalReview {
  requestId: string;
  sessionId: string;
  runId: string;
  toolName: string;
  args?: Record<string, unknown>;
  state: string;
  expiresAt?: string;
  reasonCode?: string;
  summary?: string;
}

/** One pending decision as the Core projects it. */
export interface CoreDecision {
  requestId: string;
  kind: "approval" | "question";
  runId: string;
  sessionId: string;
  payload: Record<string, unknown>;
  /**
   * ISO instant the Runtime terminalizes this decision at, or absent when the
   * Core grants no deadline. It is rendered as a countdown; the front end never
   * invents its own timeout.
   */
  expiresAt?: string;
}

/** One attachment (or generated artifact) row, as the Core projects it. */
export interface CoreAttachment {
  attachmentId: string;
  filename: string;
  kind: string;
  mediaType: string;
  size: number;
  /** Lifecycle status: `input` for an uploaded file, `generated` for an artifact. */
  status: string;
  runId: string;
  createdAt: string;
}

/** One staged input resource, as `input.prepare` projects it. */
export interface CorePreparedInput {
  resourceId: string;
  kind: string;
  relativePath: string;
  filename: string;
  mediaType: string;
  bytes: number;
}

/** One persisted session row, as `session.listPersisted` projects it. */
export interface CoreSessionListEntry {
  sessionId: string;
  workDir: string;
  /** ISO timestamp of the session's last activity. */
  modTime: string;
  messageCount: number;
  preview: string;
  title?: string;
  projectId?: string;
  pinned?: boolean;
  execution?: {
    state: string;
    running: boolean;
    busy: boolean;
    ownerPid?: number;
  };
}

/** One Core project row as `project.list` projects it. */
export interface CoreProject {
  id: string;
  name: string;
  sessionCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

/** One session metadata update result (`session.setMeta`). */
export interface CoreSessionMeta {
  pinned: boolean;
  projectId: string | null;
  updatedAt: string;
}

/** One directory listing for the WebUI workspace picker. */
export interface CoreWorkspaceListing {
  path: string;
  name: string;
  parent: string | null;
  home: string | null;
  directories: Array<{ name: string; path: string }>;
}

/** One turn of a session's durable conversation (`session.transcript`). */
export interface CoreTranscriptMessage {
  role: "user" | "assistant";
  text: string;
}

/** One provider entry of the model catalog (`model.catalog`). */
export interface CoreProviderCatalogEntry {
  id: string;
  configured: boolean;
  isDefault: boolean;
  api: string;
  baseUrl: string;
  modelCount: number;
  models: Array<{ id: string; name: string }>;
}

/** DSH WebUI client-half metadata as `manage.plugins.list` projects it. */
export interface CorePluginWebuiClient {
  declared: boolean;
  platform: string;
  available: boolean;
  inject: string[];
  external: string[];
  reason: string;
}

/** One plugin package as `manage.plugins.list` projects it. */
export interface CorePluginEntry {
  id: string;
  source: string;
  path: string;
  apiVersion: number;
  contributes: string[];
  hooks: string[];
  trusted: boolean;
  enabled: boolean;
  loaded: boolean;
  reason: string;
  webuiClient?: CorePluginWebuiClient;
}

/** One DSH WebUI client bundle read back from the Core. */
export interface CoreWebuiPluginBundle {
  id: string;
  packageName: string;
  code: string;
  bytes: number;
}

/** One registered appearance theme as `manage.appearance.list` projects it. */
export interface CoreAppearanceTheme {
  id: string;
  name: string;
  description: string;
  version: string;
  pluginId: string;
  source: string;
  targets: string[];
  themeType: string;
  modes: string[];
  variables: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  colors?: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  wallpaper: {
    mediaType: string;
    bytes: number;
    sha256?: string;
    width?: number;
    height?: number;
    alt?: string;
  } | null;
  compatibility?: {
    format?: string;
    formatVersion?: string;
    source?: string;
    sourceVersion?: string;
    unsupported?: string[];
  };
  selected: boolean;
}

/** The appearance list/selection projection. */
export interface CoreAppearanceSnapshot {
  available: boolean;
  selectedId: string;
  themes: CoreAppearanceTheme[];
  incompatible: Array<{ pluginId: string; reason: string }>;
}

/** One declared appearance resource read back from the Core. */
export interface CoreAppearanceResource {
  themeId: string;
  resource: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  contentBase64: string;
}

/**
 * One decision request as it arrives over the event socket.
 *
 * A reverse request is a JSON-RPC *request* (it carries an id the Core is
 * waiting on), so its shape differs from a `run.event` notification: the client
 * must answer it on the same socket or the run stays parked forever.
 */
export interface CoreDecisionRequest {
  /**
   * The JSON-RPC id the Core waits for. It is the canonical decision identity
   * for an approval or a question, which is a string, so a numeric id is only
   * what a synthetic request would carry.
   */
  id: string | number;
  method: string;
  params: CoreDecision;
}

/**
 * Raised when the Core refuses a call for want of credentials.
 *
 * The status is what distinguishes it: a 401 means the page never had a password
 * (or the one it held is wrong), which is a prompt, not a failure. Everything
 * else stays a plain `Error` and is surfaced as an error row.
 */
export class CoreClientAuthError extends Error {
  readonly status: number;

  constructor(method: string, status: number) {
    super(`core rpc ${method} failed: HTTP ${status}`);
    this.name = "CoreClientAuthError";
    this.status = status;
  }
}

/** One JSON-RPC request body. */
interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** One JSON-RPC response body. */
interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** One `run.event` notification delivered over the event socket. */
interface RunEventNotification {
  jsonrpc: "2.0";
  method: "run.event";
  params: CoreRuntimeEventFrame;
}

/** Anything the event socket can deliver: a run frame or a decision request. */
export type SocketMessage =
  | { kind: "frame"; frame: CoreRuntimeEventFrame }
  | { kind: "decision_request"; request: CoreDecisionRequest }
  | { kind: "approval_review"; review: CoreApprovalReview };

/** Options for {@link CoreClient}. */
export interface CoreClientOptions {
  /** Core base URL, for example `http://127.0.0.1:27183`. */
  baseUrl: string;
  /** Core password, sent as a Bearer token when authentication is enabled. */
  password?: string;
  /** Stable client identity shared by the RPC and event channels. */
  clientId?: string;
  /** Injectable fetch for tests. */
  fetch?: typeof fetch;
  /** Injectable WebSocket for tests. */
  webSocket?: typeof WebSocket;
}

/** A live subscription handle. */
export interface RunSubscription {
  close(): void;
  /** Notified when the socket ends without an explicit close(). */
  onClose?(listener: (reason: string) => void): () => void;
}

/** The canonical events of one run, in delivery order. */
export type RunEventListener = (event: CoreRuntimeEventFrame) => void;

/**
 * A minimal Core client for the WebUI.
 *
 * It owns exactly what a browser front end needs: JSON-RPC calls, a live event
 * subscription, and replay of an existing run's history. Everything else (the
 * Runtime, sessions, decisions) stays behind the Core protocol.
 */
export class CoreClient {
  readonly #baseUrl: string;
  #password: string;
  readonly #clientId: string;
  readonly #fetch: typeof fetch;
  readonly #webSocket: typeof WebSocket;
  /** Reverse-request listeners; a parked run must never wait for one. */
  readonly #decisionListeners = new Set<
    (request: CoreDecisionRequest) => void
  >();
  readonly #approvalReviewListeners = new Set<
    (review: CoreApprovalReview) => void
  >();
  #nextId = 1;
  /** The sockets this client opened, so an answer can be written back. */
  readonly #sockets = new Set<WebSocket>();

  constructor(options: CoreClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#password = options.password ?? "";
    this.#clientId = options.clientId ?? createClientId();
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
    this.#webSocket = options.webSocket ?? WebSocket;
  }

  /** The stable identity this client presents on both channels. */
  get clientId(): string {
    return this.#clientId;
  }

  /**
   * Sets (or replaces) the Core password after construction.
   *
   * A page that opens without credentials discovers it needs one from the first
   * 401, and the password is kept in memory only: it is never written to
   * `localStorage`, a cookie, or the desktop-style local store, because a
   * browser's persisted state is not a credential store (proposal §12.2).
   */
  setPassword(password: string): void {
    this.#password = password.trim();
  }

  /** Reports whether this client holds a password. */
  get hasPassword(): boolean {
    return this.#password !== "";
  }

  /** Calls one Core JSON-RPC method. */
  async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const body: RpcRequest = {
      jsonrpc: "2.0",
      id: this.#nextId++,
      method,
      ...(params === undefined ? {} : { params }),
    };
    const response = await this.#fetch(`${this.#baseUrl}/rpc`, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new CoreClientAuthError(method, response.status);
      }
      throw new Error(`core rpc ${method} failed: HTTP ${response.status}`);
    }
    const parsed = (await response.json()) as RpcResponse;
    if (parsed.error !== undefined) {
      throw new Error(`core rpc ${method}: ${parsed.error.message}`);
    }
    return parsed.result as T;
  }

  /** Creates a session and returns its id. */
  async createSession(workDir: string): Promise<string> {
    const result = await this.call<{ sessionId: string }>("session.create", {
      workDir,
      // The WebUI is an interactive projection; declaring its source keeps
      // yolo/os runs on interactive approval semantics instead of the Core
      // host's unattended fallback.
      source: "web",
    });
    return result.sessionId;
  }

  /** Binds one persisted session as the resident Core session. */
  async openSession(sessionId: string, workDir?: string): Promise<void> {
    await this.call("session.open", {
      sessionId,
      source: "web",
      ...(workDir === undefined || workDir === "" ? {} : { workDir }),
    });
  }

  /** Browses one host directory (empty path starts at the Core cwd). */
  async browseWorkspace(path?: string): Promise<CoreWorkspaceListing> {
    return await this.call<CoreWorkspaceListing>("manage.workspace.browse", {
      ...(path === undefined || path === "" ? {} : { path }),
    });
  }

  /** Opens the Core host's native OS directory chooser; null on cancel. */
  async pickWorkspace(): Promise<string | null> {
    const result = await this.call<{ path: string | null }>(
      "manage.workspace.pick",
      {},
    );
    return typeof result.path === "string" && result.path !== ""
      ? result.path
      : null;
  }

  /** Lists the persisted sessions of one working directory. */
  async listSessions(workDir?: string): Promise<CoreSessionListEntry[]> {
    const result = await this.call<unknown>(
      "session.listPersisted",
      workDir === undefined ? {} : { workDir },
    );
    return asArray<CoreSessionListEntry>(result);
  }

  /** Lists every persisted session across all workspaces. */
  async listAllSessions(): Promise<CoreSessionListEntry[]> {
    const result = await this.call<unknown>("session.listPersisted", {
      all: true,
    });
    return asArray<CoreSessionListEntry>(result);
  }

  /** Lists the Core's project groups. */
  async listProjects(): Promise<CoreProject[]> {
    const result = await this.call<{ projects?: CoreProject[] }>(
      "project.list",
      {},
    );
    return Array.isArray(result?.projects) ? result.projects : [];
  }

  /** Creates one Core project group. */
  async createProject(name: string): Promise<CoreProject> {
    return await this.call<CoreProject>("project.create", { name });
  }

  /** Renames one Core project group. */
  async renameProject(id: string, name: string): Promise<CoreProject> {
    return await this.call<CoreProject>("project.rename", { id, name });
  }

  /** Deletes one Core project group; its sessions become ungrouped. */
  async deleteProject(id: string): Promise<void> {
    await this.call("project.delete", { id });
  }

  /** Moves/pins one persisted session in Core metadata. */
  async setSessionMeta(
    sessionId: string,
    patch: { pinned?: boolean; projectId?: string | null },
  ): Promise<CoreSessionMeta> {
    return await this.call<CoreSessionMeta>("session.setMeta", {
      sessionId,
      ...patch,
    });
  }

  /** Removes one persisted session (Core-owned session lifecycle). */
  async deleteSession(sessionId: string): Promise<void> {
    await this.call("session.delete", { sessionId });
  }

  /** Projects one session's durable conversation turns. */
  async transcript(sessionId: string): Promise<CoreTranscriptMessage[]> {
    const result = await this.call<unknown>("session.transcript", {
      sessionId,
    });
    return asArray<CoreTranscriptMessage>(result);
  }

  /** Forks one persisted session into a child branch owned by the Core. */
  async forkSession(
    sessionId: string,
    titleMode?: string,
  ): Promise<{ sessionId: string }> {
    return await this.call<{ sessionId: string }>("session.fork", {
      sessionId,
      ...(titleMode === undefined || titleMode === "" ? {} : { titleMode }),
    });
  }

  /** Reads the secret-safe effective settings view for one working directory. */
  async settings(workDir?: string): Promise<Record<string, unknown>> {
    return await this.call<Record<string, unknown>>("manage.settings.get", {
      ...(workDir === undefined ? {} : { workDir }),
    });
  }

  /** Applies one sparse settings patch and returns the refreshed view. */
  async updateSettings(
    updates: Record<string, unknown>,
    workDir?: string,
  ): Promise<Record<string, unknown>> {
    return await this.call<Record<string, unknown>>("manage.settings.patch", {
      patch: updates,
      ...(workDir === undefined ? {} : { workDir }),
    });
  }

  /** Projects the provider/model catalog for one working directory. */
  async modelCatalog(workDir?: string): Promise<CoreProviderCatalogEntry[]> {
    const result = await this.call<unknown>(
      "model.catalog",
      workDir === undefined ? {} : { workDir },
    );
    return asArray<CoreProviderCatalogEntry>(result);
  }

  /**
   * Projects the plugin packages this Core knows about.
   *
   * The method is additive (`manage.*`), so a Core that predates it answers
   * "method not found"; the screen treats that as "no plugin panel" rather than
   * as an error.
   */
  async plugins(): Promise<CorePluginEntry[]> {
    const result = await this.call<{
      available: boolean;
      plugins: CorePluginEntry[];
    }>("manage.plugins.list", {});
    if (result.available !== true) return [];
    return result.plugins ?? [];
  }

  /** Enables or disables one plugin package through Core settings. */
  async setPluginEnabled(
    id: string,
    enabled: boolean,
  ): Promise<CorePluginEntry[]> {
    const result = await this.call<{
      available?: boolean;
      plugins?: CorePluginEntry[];
    }>("manage.plugins.set", { id, enabled });
    if (result?.available === true && Array.isArray(result.plugins)) {
      return result.plugins;
    }
    return await this.plugins();
  }

  /** Lists installed/trusted appearance themes and the current selection. */
  async appearances(): Promise<CoreAppearanceSnapshot> {
    const result = await this.call<CoreAppearanceSnapshot>(
      "manage.appearance.list",
      {},
    );
    return normalizeAppearanceSnapshot(result);
  }

  /** Selects one appearance theme, or clears it with `id: null`. */
  async setAppearance(
    id: string | null,
    enabled = true,
  ): Promise<CoreAppearanceSnapshot> {
    const result = await this.call<CoreAppearanceSnapshot>(
      "manage.appearance.set",
      { id, enabled },
    );
    return normalizeAppearanceSnapshot(result);
  }

  /** Reads one declared appearance resource (the only allowed slot is wallpaper). */
  async fetchAppearanceResource(
    themeId: string,
    resource = "wallpaper",
  ): Promise<CoreAppearanceResource> {
    return await this.call<CoreAppearanceResource>(
      "manage.appearance.resource",
      { themeId, resource },
    );
  }

  /**
   * Reads one trusted, enabled DSH WebUI client bundle for the browser
   * module loader. The Core validates trust and containment; the browser still
   * receives code, never a filesystem path.
   */
  async pluginBundle(id: string): Promise<CoreWebuiPluginBundle> {
    return await this.call<CoreWebuiPluginBundle>(
      "manage.webui.plugin.bundle",
      { id },
    );
  }

  /**
   * Stages one file as a Runtime input resource. The returned object is the
   * opaque reference `session.prompt` accepts; the browser never learns a
   * storage path or constructs provider content.
   */
  async prepareInput(input: {
    sessionId: string;
    name: string;
    mediaType: string;
    contentBase64: string;
    kind?: string;
  }): Promise<CorePreparedInput> {
    return await this.call<CorePreparedInput>("input.prepare", {
      sessionId: input.sessionId,
      name: input.name,
      mediaType: input.mediaType,
      contentBase64: input.contentBase64,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
    });
  }

  /** Sends one prompt and returns the accepted run. */
  async prompt(
    sessionId: string,
    text: string,
    preparedInputs?: CorePreparedInput[],
  ): Promise<{ runId: string; agentId?: string }> {
    return await this.call<{ runId: string; agentId?: string }>(
      "session.prompt",
      {
        sessionId,
        text,
        ...(preparedInputs === undefined || preparedInputs.length === 0
          ? {}
          : { preparedInputs }),
      },
    );
  }

  /** Replays one run's persisted events from a cursor. */
  async replay(
    sessionId: string,
    runId: string,
    cursor = 0,
  ): Promise<CoreRuntimeEventFrame[]> {
    const result = await this.call<unknown>("run.events.replay", {
      sessionId,
      runId,
      cursor,
    });
    // The Core answers with the frames themselves, not an envelope. Reading it
    // as an envelope silently returns nothing, which leaves a run that finished
    // before this tab's socket connected stuck in "running" forever.
    return asArray<CoreRuntimeEventFrame>(result);
  }

  /**
   * Subscribes to one run's live events. Replayed history arrives first (from
   * `cursor`), then live frames, in sequence order.
   *
   * The upgrade carries a one-time ticket when this client holds a password: a
   * browser cannot set the Authorization header the Core otherwise requires, and
   * the ticket is minted for this tab's identity so the socket and the RPC
   * channel stay one Core client. Without a password (a local, unauthenticated
   * Core) the socket dials exactly as before.
   */
  async subscribeRunEvents(
    sessionId: string,
    runId: string,
    listener: RunEventListener,
    cursor = 0,
  ): Promise<RunSubscription> {
    const url = await this.#eventSocketUrl();
    // Offer the JSON-RPC channel's identity as a subprotocol so the upgrade is
    // attributed to this client instead of a second, generated one.
    const socket = new this.#webSocket(url, [
      `${CORE_CLIENT_ID_SUBPROTOCOL_PREFIX}${this.#clientId}`,
    ]);
    // The socket is tracked from creation, so an answer can be written back on
    // it even while it is still connecting.
    this.#sockets.add(socket);
    let closed = false;
    const closeListeners = new Set<(reason: string) => void>();
    const notifyClose = (reason: string): void => {
      if (closed) return;
      closed = true;
      this.#sockets.delete(socket);
      for (const listener of [...closeListeners]) {
        try {
          listener(reason);
        } catch {
          // A close listener must not break socket teardown.
        }
      }
      closeListeners.clear();
    };
    socket.addEventListener("open", () => {
      // The subscription request carries the same client id as every RPC call,
      // so the Core attributes it to this client rather than to a second one.
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "run.events.subscribe",
          params: { sessionId, runId, cursor },
        }),
      );
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      const detail =
        event.reason !== ""
          ? event.reason
          : event.code !== 0
            ? `WebSocket closed (${String(event.code)})`
            : "event socket closed";
      notifyClose(detail);
    });
    socket.addEventListener("error", () => {
      notifyClose("event socket error");
    });
    socket.addEventListener("message", (raw: MessageEvent) => {
      if (closed) return;
      const message = parseSocketMessage(raw.data);
      if (message === undefined) return;
      if (message.kind === "decision_request") {
        for (const listener of [...this.#decisionListeners]) {
          listener(message.request);
        }
        return;
      }
      if (message.kind === "approval_review") {
        for (const listener of [...this.#approvalReviewListeners]) {
          listener(message.review);
        }
        return;
      }
      if (message.frame.runId !== runId) return;
      listener(message.frame);
    });
    return {
      close: () => {
        if (closed) return;
        closed = true;
        closeListeners.clear();
        this.#sockets.delete(socket);
        socket.close();
      },
      onClose: (listener) => {
        if (closed) {
          listener("event socket closed");
          return () => {};
        }
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      },
    };
  }

  /**
   * Answers one reverse request on the socket that delivered it.
   *
   * The Core parks the run on this answer, so it is written on the event
   * channel rather than over `/rpc`: a request issued over a connection is
   * answered over the same connection. Returns false when no socket of this
   * client is open, which is the caller's signal to fall back to the
   * client-driven resolution instead of losing the answer.
   */
  respondDecision(request: CoreDecisionRequest, result: unknown): boolean {
    for (const socket of this.#sockets) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result,
        }),
      );
      return true;
    }
    return false;
  }

  /**
   * Subscribes to the Core's reverse requests. Returns the unsubscribe handle.
   *
   * The listener is registered for the client's lifetime rather than per run:
   * a decision can arrive while no run of this tab is active, and a parked run
   * must never wait for a listener attached only when a run starts.
   */
  onDecisionRequest(
    listener: (request: CoreDecisionRequest) => void,
  ): () => void {
    this.#decisionListeners.add(listener);
    return () => {
      this.#decisionListeners.delete(listener);
    };
  }

  /** Subscribes to Core background AI approval review state notifications. */
  onApprovalReview(listener: (review: CoreApprovalReview) => void): () => void {
    this.#approvalReviewListeners.add(listener);
    return () => {
      this.#approvalReviewListeners.delete(listener);
    };
  }

  /** Takes over one in-flight background AI approval review for manual answer. */
  async takeOverApprovalReview(
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    await this.call("approval.review.takeover", { sessionId, requestId });
  }

  /** Lists the decisions of one run that are still waiting on a human. */
  async listDecisions(
    sessionId: string,
    runId: string,
  ): Promise<CoreDecision[]> {
    const result = await this.call<{ decisions: CoreDecision[] }>(
      "decision.list",
      { sessionId, runId },
    );
    return result.decisions ?? [];
  }

  /** Answers one pending approval (the client-driven resolution path). */
  async resolveApproval(
    sessionId: string,
    requestId: string,
    approved: boolean,
  ): Promise<void> {
    await this.call("approval.resolve", {
      sessionId,
      requestId,
      approved,
    });
  }

  /** Answers one pending question (the client-driven resolution path). */
  async resolveQuestion(
    sessionId: string,
    requestId: string,
    answer: string,
  ): Promise<void> {
    await this.call("question.resolve", { sessionId, requestId, answer });
  }

  /**
   * Lists one session's attachments, optionally by lifecycle status. A blank
   * status returns every row, which is what an "all files" panel shows.
   */
  async listAttachments(
    sessionId: string,
    status = "",
  ): Promise<CoreAttachment[]> {
    const result = await this.call<{ attachments: CoreAttachment[] }>(
      "attachment.list",
      { sessionId, ...(status === "" ? {} : { status }) },
    );
    return result.attachments ?? [];
  }

  /**
   * Uploads one file into the Runtime's attachment storage and returns its
   * canonical identity. The bytes are base64-encoded because the Core protocol
   * is JSON; the Runtime owns the stored copy from here on.
   */
  async storeAttachment(input: {
    sessionId: string;
    runId: string;
    filename: string;
    kind: string;
    mediaType: string;
    contentBase64: string;
  }): Promise<CoreAttachment> {
    return await this.call<CoreAttachment>("attachment.store", input);
  }

  /**
   * Reads one attachment back as base64 bytes. Used for a download link: the
   * browser never learns a storage path, only the canonical id.
   */
  async fetchAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<{ filename: string; mediaType: string; contentBase64: string }> {
    return await this.call<{
      filename: string;
      mediaType: string;
      contentBase64: string;
    }>("attachment.fetch", { sessionId, attachmentId });
  }

  /** Mints a one-time ticket for this tab and builds the `/events` URL. */
  async #eventSocketUrl(): Promise<string> {
    const endpoint = `${this.#baseUrl.replace(/^http/, "ws")}/events`;
    if (this.#password === "") return endpoint;
    try {
      const ticket = await this.call<CoreTicket>(CORE_TICKET_METHOD, {
        clientId: this.#clientId,
      });
      if (typeof ticket?.ticket !== "string" || ticket.ticket === "") {
        return endpoint;
      }
      return `${endpoint}?${CORE_TICKET_PARAM}=${encodeURIComponent(ticket.ticket)}`;
    } catch (error) {
      if (error instanceof CoreClientAuthError) throw error;
      // A Core that predates the method (or one without authentication) still
      // answers the plain upgrade, so a failed exchange must not break the
      // subscription.
      return endpoint;
    }
  }

  /** The headers every channel sends: identity first, then credentials. */
  #headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      [CORE_CLIENT_ID_HEADER]: this.#clientId,
      ...(this.#password === ""
        ? {}
        : { authorization: `Bearer ${this.#password}` }),
    };
  }
}

/** Normalizes the appearance snapshot shape from an older/partial Core. */
export function normalizeAppearanceSnapshot(
  value: Partial<CoreAppearanceSnapshot> | undefined,
): CoreAppearanceSnapshot {
  return {
    available: value?.available === true,
    selectedId: typeof value?.selectedId === "string" ? value.selectedId : "",
    themes: Array.isArray(value?.themes) ? value.themes : [],
    incompatible: Array.isArray(value?.incompatible) ? value.incompatible : [],
  };
}

/** Parses one `run.event` notification, ignoring everything else. */
export function parseNotification(
  data: unknown,
): RunEventNotification | undefined {
  const message = parseSocketMessage(data);
  if (message === undefined || message.kind !== "frame") return undefined;
  return {
    jsonrpc: "2.0",
    method: "run.event",
    params: message.frame,
  };
}

/**
 * Parses one event-socket message into either a run frame or a decision
 * request. A reverse request is recognized by carrying an `id` and one of the
 * decision methods; everything unrecognized is ignored, never fatal.
 */
export function parseSocketMessage(data: unknown): SocketMessage | undefined {
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  const method = record["method"];
  const params = record["params"];
  if (typeof method !== "string") return undefined;
  if (params === null || typeof params !== "object") return undefined;
  if (method === "run.event") {
    return { kind: "frame", frame: params as CoreRuntimeEventFrame };
  }
  if (method === CORE_APPROVAL_REVIEW_NOTIFICATION) {
    const review = asApprovalReview(params);
    if (review === undefined) return undefined;
    return { kind: "approval_review", review };
  }
  if (
    method === CORE_APPROVAL_REQUEST_METHOD ||
    method === CORE_QUESTION_REQUEST_METHOD
  ) {
    const id = record["id"];
    if (typeof id !== "number" && typeof id !== "string") return undefined;
    return {
      kind: "decision_request",
      request: { id, method, params: asDecision(params) },
    };
  }
  return undefined;
}

/** Projects one approval-review notification body, tolerating malformed ones. */
function asApprovalReview(params: object): CoreApprovalReview | undefined {
  const record = params as Record<string, unknown>;
  const requestId =
    typeof record["requestId"] === "string"
      ? record["requestId"]
      : typeof record["approvalId"] === "string"
        ? record["approvalId"]
        : "";
  const state = typeof record["state"] === "string" ? record["state"] : "";
  if (requestId === "" || state === "") return undefined;
  const args =
    record["args"] !== null &&
    typeof record["args"] === "object" &&
    !Array.isArray(record["args"])
      ? (record["args"] as Record<string, unknown>)
      : undefined;
  return {
    requestId,
    sessionId:
      typeof record["sessionId"] === "string" ? record["sessionId"] : "",
    runId: typeof record["runId"] === "string" ? record["runId"] : "",
    toolName: typeof record["toolName"] === "string" ? record["toolName"] : "",
    ...(args === undefined ? {} : { args }),
    state,
    ...(typeof record["expiresAt"] === "string" && record["expiresAt"] !== ""
      ? { expiresAt: record["expiresAt"] }
      : {}),
    ...(typeof record["reasonCode"] === "string"
      ? { reasonCode: record["reasonCode"] }
      : {}),
    ...(typeof record["summary"] === "string"
      ? { summary: record["summary"] }
      : {}),
  };
}

/** Projects one reverse-request body as a decision, tolerating malformed ones. */
function asDecision(params: object): CoreDecision {
  const record = params as Record<string, unknown>;
  const payload: Record<string, unknown> = { ...record };
  const requestId =
    typeof record["requestId"] === "string"
      ? (record["requestId"] as string)
      : typeof record["approvalId"] === "string"
        ? (record["approvalId"] as string)
        : typeof record["questionId"] === "string"
          ? (record["questionId"] as string)
          : "";
  const kind =
    typeof record["kind"] === "string"
      ? (record["kind"] as CoreDecision["kind"])
      : "approval";
  return {
    requestId,
    kind: kind === "question" ? "question" : "approval",
    runId:
      typeof record["runId"] === "string" ? (record["runId"] as string) : "",
    sessionId:
      typeof record["sessionId"] === "string"
        ? (record["sessionId"] as string)
        : "",
    payload,
  };
}

/** Creates a per-tab client identity. */
export function createClientId(): string {
  const random =
    globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  return `webui-${random}`;
}

/**
 * Reads one Core projection that is a bare array.
 *
 * The Core answers list projections as the array itself; a wrapper object with
 * the list under a named key is accepted too, so a Core that grows an envelope
 * around an existing list does not break this front end.
 */
function asArray<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result === null || typeof result !== "object") return [];
  for (const value of Object.values(result as Record<string, unknown>)) {
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

/** Extracts the canonical Agent event type of one frame, when present. */
export function eventTypeOf(
  frame: CoreRuntimeEventFrame,
): EventType | undefined {
  const agentEvent = frame.payload["agentEvent"];
  if (agentEvent === null || typeof agentEvent !== "object") return undefined;
  const type = (agentEvent as Record<string, unknown>)["type"];
  return typeof type === "number" ? type : undefined;
}
