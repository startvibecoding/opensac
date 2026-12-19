import { type Settings } from "../config/settings.ts";
import {
  type CoreRpcId,
  type CoreRpcParams,
  type CoreRpcResponse,
} from "./protocol.ts";

/** A front-end-neutral runtime source identifier. */
export type CoreRuntimeSource = string;

export type CoreReverseRequest = (
  id: CoreRpcId,
  method: string,
  params?: CoreRpcParams,
) => Promise<CoreRpcResponse>;

/** A front-end-neutral session creation request. */
export interface CoreSessionCreateInput {
  workDir: string;
  providerName?: string;
  modelID?: string;
  mode?: string;
  thinkingLevel?: string;
  capabilities?: Record<string, boolean>;
  /**
   * Runtime source recorded on the session's runs (for example `cli` for the
   * print action); empty falls back to the Core host's own source.
   */
  source?: string;
  /** Run-record approval policy (`runtime`, `print`, ...). */
  approvalPolicy?: string;
  /** Run-record question policy (`runtime`, `unattended`, ...). */
  questionPolicy?: string;
  /**
   * Optional existing session identity to adopt (open-or-create semantics).
   * Clients use it to rebind to a session that already has a persisted
   * identity (for example after a fork or reload); the Core still owns the
   * session lifecycle.
   */
  sessionId?: string;
}

/** One session-open request. */
export interface CoreSessionOpenInput {
  sessionId: string;
  workDir?: string;
  /**
   * Runtime source of the front end opening the session. A persisted session
   * reopened after a Core restart resolves its run policy from this identity,
   * so an interactive TUI/WebUI open keeps interactive approval semantics
   * instead of falling back to the Core host's unattended source.
   */
  source?: string;
}

/** One Runtime-materialized input resource staged before a prompt. */
export interface CorePreparedInput {
  resourceId: string;
  kind: string;
  relativePath: string;
  filename: string;
  mediaType: string;
  bytes: number;
}

/** One materialized-input intake request (content travels base64-encoded). */
export interface CorePrepareInput {
  name: string;
  mediaType: string;
  contentBase64: string;
  kind?: string;
}

/** The neutral projection of one discovered skill. */
export interface CoreSkillView {
  name: string;
  source: string;
  description: string;
  active: boolean;
}

/**
 * The neutral projection of one plugin package (proposal §6.4/§12.2.6).
 *
 * Discovery and trust are projected without importing the package: a management
 * list must stay safe when a package on disk is broken or hostile, exactly like
 * `opensac plugin list`. For a discovered package, `loaded` is therefore only
 * ever true when a resident session of this Core already holds it in its host. A
 * compiled-in capability has nothing to load; its `loaded` mirrors `enabled`, so
 * a disabled built-in is never claimed as running.
 */
/** DSH WebUI client-half metadata projected for the plugin inventory. */
export interface CorePluginWebuiClientView {
  /** Whether package.json declares `dsh.client`. */
  declared: boolean;
  /** Declared client platform (`web` is the supported WebUI platform). */
  platform: string;
  /** Whether an in-package `exports["./client"]` bundle is available. */
  available: boolean;
  /** Informational client package edges from `dsh.client.inject`. */
  inject: string[];
  /** Additional baseline module-table requests from `dsh.client.external`. */
  external: string[];
  /** Compatibility reason when the client half is unavailable; empty when usable. */
  reason: string;
}

export interface CorePluginView {
  /** The manifest id, which is the trust key. */
  id: string;
  /** Which discovery layer the package came from. */
  source: string;
  /** Absolute path of the package directory. */
  path: string;
  apiVersion: number;
  /** The seams the manifest declares (`tools`, `hooks`, ...). */
  contributes: string[];
  /** The hook points the manifest declares. */
  hooks: string[];
  /** Whether the user granted this id trust. */
  trusted: boolean;
  /** Whether discovery kept the package (a declaration may disable it). */
  enabled: boolean;
  /** Whether a resident session's host actually loaded it. */
  loaded: boolean;
  /** Why the package was skipped or rejected; empty when healthy. */
  reason: string;
  /** DSH WebUI client-half compatibility metadata; absent for non-client packages. */
  webuiClient?: CorePluginWebuiClientView;
}

/** Capability discovery metadata keyed by capability name. */
export type CoreCapabilityView = Record<
  string,
  { enabled: boolean; available: boolean }
>;

/** The secret-safe catalog entry for one built-in or configured provider. */
export interface CoreProviderCatalogView {
  id: string;
  /** Whether settings.json carries an explicit block for this provider. */
  configured: boolean;
  isDefault: boolean;
  /** Raw configured API kind/base URL/model count (empty when unconfigured). */
  api: string;
  baseUrl: string;
  modelCount: number;
  /** Preset-filled model listing (the Core-owned model catalog). */
  models: Array<{ id: string; name: string; reasoning?: boolean }>;
}

/** The session-owned rule/extra system-prompt context. */
export interface CoreSessionContextView {
  ruleContent: string;
  extraContext: string;
}

/** The neutral projection of one discoverable expert bundle. */
export interface CoreExpertSummaryView {
  name: string;
  displayName: { zh: string; en: string };
  expertType: string;
  source: string;
  invalid: boolean;
  invalidReason: string;
}

/** One expert member row in a team bundle projection. */
export interface CoreExpertMemberView {
  id: string;
  name: { zh: string; en: string };
  profession: { zh: string; en: string };
  role: string;
}

/** The neutral projection of one expert bundle's details. */
export interface CoreExpertBundleView {
  name: string;
  displayName: { zh: string; en: string };
  expertType: string;
  invalid: boolean;
  invalidReason: string;
  members: CoreExpertMemberView[];
}

/** The resolved expert binding of one session. */
export interface CoreExpertStateView {
  expertId: string;
}

/** The neutral projection of one managed agent (sub-agent/delegate/ESM role). */
export interface CoreAgentView {
  id: string;
  /** Parent agent ID; empty for a root agent. */
  parent: string;
  children: string[];
  /** Managed scheduling state; empty when no status row exists yet. */
  state: string;
}

/** The neutral, JSON-safe projection of one ESM objective row. */
export interface CoreEsmObjectiveView {
  sessionId: string;
  esmId: string;
  objective: string;
  status: string;
  tokensUsed: number;
  timeUsedMs: number;
  blockedCount: number;
  blockedReason: string;
  blockedRunId: string;
  completionReason: string;
  completionRunId: string;
  completionReview: string;
  phase: string;
  progressSummary: string;
  remainingWork: string[];
  rejectionCount: number;
  rejectionRunId: string;
  recoveryCount: number;
  recoveryReason: string;
  createdAt: string;
  updatedAt: string;
}

/** The ESM supervisor projection for one session. */
export interface CoreEsmView {
  objective: CoreEsmObjectiveView | null;
  /** Whether a Core-owned continuation worker is currently running. */
  workerRunning: boolean;
  /** The role agent currently executing, if any. */
  activeAgentId: string;
}

/** One ESM supervisor mutation request. */
export interface CoreEsmCommandInput {
  sessionId: string;
  action: "create" | "edit" | "pause" | "resume" | "guide" | "clear";
  /** The objective text for `create`/`edit`. */
  objective?: string;
  /** The guidance text for `guide`. */
  guide?: string;
}

/** One accepted ESM continuation worker. */
export interface CoreEsmContinuation {
  runId: string;
  /** False when no new worker started (idle or already running). */
  started: boolean;
}

/** One transient side-query prompt (read-only, no session history mutation). */
export interface CoreTransientPromptInput {
  sessionId: string;
  question: string;
  /** Per-query policy overrides; empty fields fall back to session config. */
  providerName?: string;
  modelID?: string;
  thinkingLevel?: string;
}

/** The collected answer of one transient side query. */
export interface CoreTransientPromptResult {
  answer: string;
}

/** A forced conversation compaction accepted by the Core Runtime Host. */
export interface CoreCompactAccepted {
  sessionId: string;
  runId: string;
  status: "running";
}

/** The public, adapter-neutral view of a Core-owned session. */
export interface CoreSessionView {
  sessionId: string;
  workDir: string;
  source: CoreRuntimeSource;
  providerName: string;
  modelID: string;
  mode: string;
  thinkingLevel: string;
  capabilities: Record<string, boolean>;
  /** Run-record approval policy resolved for this session's runs. */
  approvalPolicy: string;
  /** Run-record question policy resolved for this session's runs. */
  questionPolicy: string;
  /** Latest persisted display title, if one exists. */
  title?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One rendered turn of a session's durable conversation, projected for a front
 * end that must reprint a resumed session's history.
 *
 * This is a presentation projection of Runtime-owned session replay, not a
 * second transcript store: the host derives it from the persisted branch, so it
 * survives a Core restart and matches what the user saw originally. Providers,
 * tool payloads, and secrets never appear; only the user's own text and the
 * assistant's visible text.
 */
export interface CoreTranscriptMessage {
  /** Whose turn this was, in the transcript's own vocabulary. */
  role: "user" | "assistant";
  /** The turn's text content; empty when the turn carried only tool calls. */
  text: string;
}

/** The canonical cross-process execution state projected for a session row. */
export interface CoreSessionExecutionView {
  state: string;
  running: boolean;
  busy: boolean;
  ownerPid: number;
}

/** The adapter-neutral summary of one persisted session row. */
export interface CoreSessionListEntry {
  sessionId: string;
  workDir: string;
  modTime: Date;
  messageCount: number;
  preview: string;
  /** Latest persisted display title (empty while untitled). */
  title?: string;
  /** The persisted Core project assignment, when one exists. */
  projectId?: string;
  /** Whether the session is pinned in the project metadata. */
  pinned?: boolean;
  /** Canonical Runtime execution state; absent when unknown/unreadable. */
  execution?: CoreSessionExecutionView;
}

/** One session metadata update (project assignment and/or pin). */
export interface CoreSessionMetaInput {
  sessionId: string;
  pinned?: boolean;
  /** `null` clears the assignment; a string moves it to that project. */
  projectId?: string | null;
}

/** The persisted session metadata projection. */
export interface CoreSessionMetaView {
  pinned: boolean;
  projectId: string | null;
  updatedAt: string;
}

/** A prompt accepted by the Core Runtime Host. */
export interface CorePromptInput {
  sessionId: string;
  text: string;
  attachments?: string[];
  metadata?: Record<string, unknown>;
  /** Per-run policy overrides; empty fields fall back to session config. */
  providerName?: string;
  modelID?: string;
  mode?: string;
  thinkingLevel?: string;
  /** Runtime-materialized resources staged before this prompt. */
  preparedInputs?: CorePreparedInput[];
}

/** The admission result for a prompt. */
export interface CorePromptAccepted {
  sessionId: string;
  runId: string;
  status: "running";
  /** The lead agent identity for this run, when the runtime exposes one. */
  agentId?: string;
}

/** A front-end-neutral Run status projection. */
export interface CoreRunView {
  sessionId: string;
  runId: string;
  status: "running" | "completed" | "cancelled" | "failed" | "timed_out";
  sequence: number;
  error?: string;
  startedAt: Date;
  updatedAt: Date;
}

/** One canonical event emitted by a Core-owned Run. */
export interface CoreRuntimeEvent {
  sessionId: string;
  runId: string;
  sequence: number;
  eventType: string;
  payload: Record<string, unknown>;
  terminal: boolean;
}

/** A prompt execution returned by a Core-owned session runtime. */
export interface CorePromptExecution {
  runId: string;
  agentId?: string;
  events?: AsyncIterable<CoreRuntimeEvent>;
}

/** A Core-owned session runtime dependency used by the host. */
export interface CoreSessionRuntime {
  readonly sessionId: string;
  prompt(input: CorePromptInput): Promise<CorePromptExecution>;
  cancelRun(runId: string): Promise<void>;
  close(): Promise<void>;
  /** The run currently executing in this session, when one is active. */
  activeRunId?(): string;
  /** Reconnects configured MCP servers and swaps their tools in place. */
  reloadMCP?(): Promise<void>;
  /** Projects this session's decisions that are still waiting on a human. */
  pendingDecisions(input: {
    sessionId: string;
    runId?: string;
  }): CorePendingDecisionView[];
  /** Answers one pending approval on behalf of a client without the live socket. */
  resolveApproval(input: {
    sessionId: string;
    requestId: string;
    approved: boolean;
  }): Promise<void>;
  /** Takes over one in-flight background AI approval review. */
  takeOverApprovalReview?(input: {
    sessionId: string;
    requestId: string;
  }): Promise<void>;
  /** Answers one pending question on behalf of a client without the live socket. */
  resolveQuestion(input: {
    sessionId: string;
    requestId: string;
    answer: string;
  }): Promise<void>;
  setSkillActive?(input: { name: string; active: boolean }): Promise<void>;
  /** Projects the discovered skill index for this session. */
  listSkills?(): Promise<CoreSkillView[]>;
  /** Materializes one input resource before a run exists. */
  prepareInput?(input: CorePrepareInput): Promise<CorePreparedInput>;
  /** Projects the session's capability discovery metadata. */
  capabilityView?(): Promise<CoreCapabilityView>;
  /** Projects the session's rule/extra system-prompt context. */
  contextView?(): Promise<CoreSessionContextView>;
  /**
   * Updates the session's rule/extra system-prompt context; absent fields keep
   * their current value.
   */
  setContext?(input: {
    ruleContent?: string;
    extraContext?: string;
  }): Promise<void>;
  /** Projects the discoverable expert bundles for this session. */
  listExperts?(): Promise<CoreExpertSummaryView[]>;
  /** Resolves one expert bundle for display. */
  inspectExpert?(expertId: string): Promise<CoreExpertBundleView>;
  /** Projects the session's resolved expert binding. */
  expertState?(): Promise<CoreExpertStateView>;
  /** Binds or unbinds the session expert (empty id unbinds). */
  setExpert?(expertId: string): Promise<void>;
  /** Takes over one in-flight background AI approval review. */
  takeOverApprovalReview?(input: {
    sessionId: string;
    requestId: string;
  }): Promise<void>;
  /** Rebinds the requested entry source of an already-resident session. */
  rebindSource?(source: string): void;
  /** Resolves, validates, persists, and applies one session mode change. */
  setMode?(mode: string): Promise<string>;
  /**
   * Validates, persists, and applies one atomic session configuration patch.
   * A rejected patch must leave both the Runtime and the persisted session
   * unchanged, so a front end never observes a half-applied composition.
   */
  setConfig?(input: {
    providerName?: string;
    modelID?: string;
    mode?: string;
    thinkingLevel?: string;
  }): Promise<{
    providerName: string;
    modelID: string;
    mode: string;
    thinkingLevel: string;
  }>;
  /** Projects the managed agent registry (delegate/ESM sub-agents). */
  listAgents?(): Promise<CoreAgentView[]>;
  /** Destroys one managed agent and its children. */
  destroyAgent?(agentId: string): Promise<void>;
  /** Enables/disables the blocking delegate tool; returns the effective state. */
  setDelegate?(enabled: boolean): Promise<boolean>;
  /** Projects the blocking delegate tool state. */
  delegateState?(): Promise<boolean>;
  /** Enables/disables one named capability option (for example `browser`). */
  setCapability?(input: {
    id: string;
    enabled: boolean;
  }): Promise<CoreCapabilityView>;
  /** Applies capability changes mirrored through `session.config.set`. */
  setCapabilities?(capabilities: Record<string, boolean>): void;
  /**
   * Projects the persisted session identity (work directory and persisted
   * mode) so the host session view reflects one canonical binding. Calling it
   * also establishes the persisted session identity for a fresh session.
   */
  persistedSummary?(): {
    workDir?: string;
    providerName?: string;
    modelID?: string;
    mode?: string;
    thinkingLevel?: string;
    title?: string;
  };
  /** Projects a newly persisted automatic title onto the live view. */
  setTitleListener?(listener: (title: string) => void): void;
  /** Projects the ESM supervisor state. */
  esmState?(): Promise<CoreEsmView>;
  /** Applies one ESM supervisor mutation and re-projects the state. */
  esmCommand?(
    input: Omit<CoreEsmCommandInput, "sessionId">,
  ): Promise<CoreEsmView>;
  /** Starts (or reports) the ESM continuation worker for this session. */
  esmContinue?(): Promise<CorePromptExecution & { started: boolean }>;
  /** Stops the running ESM continuation worker, if any. */
  esmStop?(): Promise<void>;
  /** Runs one transient side query over a read-only tool registry. */
  askTransient?(
    input: Omit<CoreTransientPromptInput, "sessionId">,
  ): Promise<CoreTransientPromptResult>;
  /** Runs one forced conversation compaction as a canonical event run. */
  compact?(): Promise<CorePromptExecution>;
  /**
   * Projects the session's durable conversation turns for a resume-time
   * reprint. Absent when the runtime has no persisted branch to replay.
   */
  transcriptMessages?(): CoreTranscriptMessage[];
  /**
   * Projects the plugin packages this session's host holds, by id, with the
   * host's own verdict for each. Absent when the runtime has no plugin door
   * (tests and lightweight views).
   */
  pluginSnapshot?(): Promise<
    Array<{
      id: string;
      state: "active" | "pending" | "rejected";
      reason: string;
    }>
  >;
}

/** Construction dependencies for the Core Runtime Host. */
export interface CoreRuntimeDependencies {
  createSessionRuntime(input: {
    sessionId: string;
    workDir: string;
    source: CoreRuntimeSource;
    providerName: string;
    modelID: string;
    mode?: string;
    thinkingLevel?: string;
    capabilities?: Record<string, boolean>;
    approvalPolicy?: string;
    questionPolicy?: string;
    settings: Settings;
    reverseRequest?: CoreReverseRequest;
    notify?: (method: string, params?: CoreRpcParams) => void;
  }): CoreSessionRuntime;
  openSessionRuntime?(input: {
    sessionId: string;
    workDir: string;
    source: CoreRuntimeSource;
    providerName: string;
    modelID: string;
    mode?: string;
    thinkingLevel?: string;
    capabilities?: Record<string, boolean>;
    approvalPolicy?: string;
    questionPolicy?: string;
    settings: Settings;
    reverseRequest?: CoreReverseRequest;
    notify?: (method: string, params?: CoreRpcParams) => void;
  }): CoreSessionRuntime;
  newId?: () => string;
  now?: () => Date;
}

export type CoreExtensionHandler = (
  method: string,
  params: CoreRpcParams,
  signal: AbortSignal,
) => Promise<unknown>;

/**
 * The canonical decision kinds a Core run can pause on.
 *
 * They are the Runtime's `DecisionKind` values, re-declared here because the
 * Core contract is front-end-neutral and must not leak Runtime module types.
 */
export const CORE_DECISION_APPROVAL = "approval";
export const CORE_DECISION_QUESTION = "question";

export type CoreDecisionKind =
  typeof CORE_DECISION_APPROVAL | typeof CORE_DECISION_QUESTION;

/**
 * One pending Approval/Question decision of a Core-owned run.
 *
 * This is the projection a front end renders, and the only way a client that
 * did not witness the live reverse request (a reloaded browser tab, a second
 * tab, a reconnecting front end) learns that a run is waiting on it. It is
 * read from the Runtime's durable decision ledger, so resolved, cancelled, and
 * expired decisions are never revived.
 */
export interface CorePendingDecisionView {
  /** The canonical decision identity (first-response-wins key). */
  requestId: string;
  kind: CoreDecisionKind;
  runId: string;
  sessionId: string;
  /**
   * The adapter-neutral request body: `toolName`/`toolArgs` for an approval,
   * `question`/`options`/`context` for a question.
   */
  payload: Record<string, unknown>;
  /**
   * ISO instant the Runtime terminalizes this decision at, or absent when the
   * session's policy grants no deadline. A front end renders it as a countdown
   * and never invents its own timeout.
   */
  expiresAt?: string;
}

/** Construction options for the shared Core Runtime Host. */
export interface CoreRuntimeHostOptions {
  source: CoreRuntimeSource;
  workDir: string;
  settings: Settings;
  providerName: string;
  modelID: string;
  dependencies: CoreRuntimeDependencies;
  extension?: CoreExtensionHandler;
  eventSink?: (event: CoreRuntimeEvent) => void;
  reverseRequest?: CoreReverseRequest;
  /** One-way push to connected front ends (for example AI review state). */
  notify?: (method: string, params?: CoreRpcParams) => void;
  /**
   * Reports a failed orphan-recovery sweep. Convergence is retried on the next
   * tick, so a report is diagnostic only and never fails startup.
   */
  onRecoveryError?: (error: Error) => void;
}

/** Result of reconnecting resident sessions' configured MCP servers. */
export interface CoreMCPReloadResult {
  reloadedSessions: string[];
  failures: string[];
}

/** The shared Core-owned runtime facade. */
export interface CoreRuntimeHost {
  createSession(input: CoreSessionCreateInput): Promise<CoreSessionView>;
  /**
   * Binds one persisted session as a resident Core session.
   *
   * `workDir` scopes the lookup to the directory the caller believes the
   * session belongs to, exactly like ACP's `session/load`. A session that does
   * not belong to that directory is rejected rather than adopted under it.
   */
  openSession(input: CoreSessionOpenInput): Promise<CoreSessionView>;
  closeSession(input: { sessionId: string }): Promise<void>;
  /** Removes one persisted session (Core-owned session lifecycle). */
  deleteSession(input: { sessionId: string }): Promise<void>;
  history(input: { sessionId: string }): Promise<CoreRuntimeEvent[]>;
  /**
   * Projects the durable conversation of one session for resume-time reprint.
   * Unlike `history` (the live event log of the current process), this reads
   * the persisted branch, so it is non-empty after a Core restart.
   */
  transcript(input: { sessionId: string }): Promise<CoreTranscriptMessage[]>;
  prompt(input: CorePromptInput): Promise<CorePromptAccepted>;
  cancelRun(input: { sessionId: string; runId: string }): Promise<CoreRunView>;
  getRun(input: {
    sessionId: string;
    runId: string;
  }): Promise<CoreRunView | undefined>;
  /**
   * Projects the decisions of one session that are still waiting on a human.
   *
   * The projection is read from the Runtime's durable decision ledger, so it
   * survives a Core restart and never revives a resolved, cancelled, or expired
   * decision. `runId` narrows the projection to one run; omitting it returns
   * every pending decision of the session.
   */
  pendingDecisions(input: {
    sessionId: string;
    runId?: string;
  }): Promise<CorePendingDecisionView[]>;
  /**
   * Answers one pending approval from a client that holds the decision identity
   * but not the live reverse request (a reloaded or reconnecting front end).
   * Throws when the decision is no longer pending, which is what
   * first-response-wins looks like from the answering side.
   */
  resolveApproval(input: {
    sessionId: string;
    requestId: string;
    approved: boolean;
  }): Promise<void>;
  /** Takes over one in-flight background AI approval review for manual answer. */
  takeOverApprovalReview?(input: {
    sessionId: string;
    requestId: string;
  }): Promise<void>;
  /** Answers one pending question; the answer is delivered verbatim. */
  resolveQuestion(input: {
    sessionId: string;
    requestId: string;
    answer: string;
  }): Promise<void>;
  listSessions(): Promise<CoreSessionView[]>;
  /**
   * Lists persisted sessions. By default scoped to one working directory;
   * `all: true` lists every persisted session across workspaces.
   */
  listPersistedSessions(input: {
    workDir?: string;
    all?: boolean;
  }): Promise<CoreSessionListEntry[]>;
  /** Updates one session's project assignment and/or pin metadata. */
  setSessionMeta?(input: CoreSessionMetaInput): Promise<CoreSessionMetaView>;
  setSessionConfig(input: {
    sessionId: string;
    mode?: string;
    thinkingLevel?: string;
    providerName?: string;
    modelID?: string;
    capabilities?: Record<string, boolean>;
  }): Promise<CoreSessionView>;
  setSessionSkill?(input: {
    sessionId: string;
    name: string;
    active: boolean;
  }): Promise<Record<string, unknown>>;
  getSessionSkillState?(input: {
    sessionId: string;
  }): Promise<Record<string, unknown>>;
  /** Projects the discovered skill index of one session. */
  listSessionSkills(input: { sessionId: string }): Promise<CoreSkillView[]>;
  /**
   * Projects the plugin packages this Core knows about: discovery, trust, and
   * what a resident session actually loaded. Never imports a package, so a
   * broken or hostile package cannot make the projection unsafe.
   */
  plugins?(): Promise<CorePluginView[]>;
  /** Materializes one input resource for a session before a run exists. */
  prepareInput(
    input: CorePrepareInput & { sessionId: string },
  ): Promise<CorePreparedInput>;
  /** Projects capability discovery metadata for one session. */
  sessionCapabilities(input: {
    sessionId: string;
  }): Promise<CoreCapabilityView>;
  /**
   * Reads one settings document. `"effective"` merges global and project
   * settings for the work directory; `"global"` returns only the fields
   * explicitly present in the global settings file (sparse editor round-trip).
   */
  settingsDocument(input: {
    scope?: "effective" | "global";
    workDir?: string;
  }): Promise<Settings>;
  /**
   * Applies one sparse settings patch (global or project scope) and returns
   * the refreshed effective document for the work directory.
   */
  updateSettingsDocument(input: {
    scope: "global" | "project";
    updates: Record<string, unknown>;
    workDir?: string;
  }): Promise<Settings>;
  /** Projects the built-in-plus-configured provider catalog. */
  providerCatalog(input: {
    workDir?: string;
  }): Promise<CoreProviderCatalogView[]>;
  /** Validates one provider/model pair; rejects with the raw cause. */
  validateProviderModel(input: {
    providerID: string;
    modelID: string;
    workDir?: string;
  }): Promise<void>;
  /** Reads the global environment-variable document. */
  envDocument(): Promise<Record<string, string>>;
  /** Replaces the global environment-variable document. */
  updateEnvDocument(input: {
    vars: Record<string, string>;
  }): Promise<Record<string, string>>;
  /** Projects one session's rule/extra system-prompt context. */
  sessionContext(input: { sessionId: string }): Promise<CoreSessionContextView>;
  /** Updates one session's rule/extra system-prompt context. */
  setSessionContext(input: {
    sessionId: string;
    ruleContent?: string;
    extraContext?: string;
  }): Promise<CoreSessionContextView>;
  /** Projects the discoverable expert bundles of one session. */
  listExperts(input: { sessionId: string }): Promise<CoreExpertSummaryView[]>;
  /** Resolves one expert bundle for display. */
  inspectExpert(input: {
    sessionId: string;
    expertId: string;
  }): Promise<CoreExpertBundleView>;
  /** Projects one session's resolved expert binding. */
  expertState(input: { sessionId: string }): Promise<CoreExpertStateView>;
  /** Binds or unbinds one session's expert (empty id unbinds). */
  setExpert(input: {
    sessionId: string;
    expertId: string;
  }): Promise<CoreExpertStateView>;
  /**
   * Forks one session's history into a child branch. A non-null `expertId`
   * applies the expert binding only to the child (empty string unbinds it).
   */
  forkSession(input: {
    sessionId: string;
    expertId?: string;
    titleMode?: string;
  }): Promise<CoreSessionView>;
  /** Projects the managed agent registry of one session. */
  listAgents(input: { sessionId: string }): Promise<CoreAgentView[]>;
  /** Destroys one managed agent and its children. */
  destroyAgent(input: { sessionId: string; agentId: string }): Promise<void>;
  /** Enables/disables the blocking delegate tool of one session. */
  setDelegate(input: {
    sessionId: string;
    enabled: boolean;
  }): Promise<{ enabled: boolean }>;
  /** Projects the blocking delegate tool state of one session. */
  delegateState(input: { sessionId: string }): Promise<{ enabled: boolean }>;
  /** Enables/disables one named capability option of one session. */
  setSessionCapability(input: {
    sessionId: string;
    id: string;
    enabled: boolean;
  }): Promise<CoreCapabilityView>;
  /** Projects the ESM supervisor state of one session. */
  esmState(input: { sessionId: string }): Promise<CoreEsmView>;
  /** Applies one ESM supervisor mutation and re-projects the state. */
  esmUpdate(input: CoreEsmCommandInput): Promise<CoreEsmView>;
  /** Starts (or reports) the ESM continuation worker of one session. */
  esmContinue(input: { sessionId: string }): Promise<CoreEsmContinuation>;
  /** Stops the running ESM continuation worker of one session. */
  esmStop(input: { sessionId: string }): Promise<void>;
  /** Runs one transient side query over a read-only tool registry. */
  transientPrompt(
    input: CoreTransientPromptInput,
  ): Promise<CoreTransientPromptResult>;
  /** Runs one forced conversation compaction as a canonical event run. */
  compact(input: { sessionId: string }): Promise<CoreCompactAccepted>;
  subscribeRunEvents(
    sessionId: string,
    runId: string,
    cursor?: number,
  ): AsyncIterableIterator<CoreRuntimeEvent>;
  close(): Promise<void>;
  /** Reconnects configured MCP servers for affected resident sessions. */
  reloadMCP?(input: {
    scope: "global" | "project";
    sessionId?: string;
    workDir?: string;
  }): Promise<CoreMCPReloadResult>;
  /** Whether any resident session currently has an active or streaming run. */
  hasActiveWork?(): boolean;
  extension?: CoreExtensionHandler;
}
