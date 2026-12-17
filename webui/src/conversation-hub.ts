// The WebUI conversation hub: one live ConversationStore per open session.
//
// The single-conversation shell closed the previous session's subscription on
// every switch, which made two projects unable to run at the same time in one
// browser tab. The hub owns a small map of stores keyed by Core session id and
// keeps every store's live subscription alive; switching only changes which
// store the screen renders. Tabs that are closed keep running in the background
// until their session is deleted or the hub is disposed.

import {
  ConversationStore,
  type ConversationState,
  type ConversationTransport,
  type RunPhase,
} from "./store.ts";

/** One open tab projected from a ConversationStore. */
export interface ConversationHubTab {
  /** Stable tab key: the session id, or `draft:<n>` while one is minted. */
  key: string;
  sessionId: string;
  workDir: string;
  title: string;
  phase: RunPhase;
  running: boolean;
  decisions: number;
  error: string;
  active: boolean;
}

/** Everything the shell reads from the hub. */
export interface ConversationHubState {
  activeKey: string;
  activeSessionId: string;
  /** Default workspace for new conversations. */
  workDir: string;
  tabs: ConversationHubTab[];
  /** Every session with a live run, including hidden background tabs. */
  runningSessionIds: string[];
}

interface HubEntry {
  key: string;
  store: ConversationStore;
  workDir: string;
  open: boolean;
  unsubscribe: () => void;
}

/** Options for {@link ConversationHub}. */
export interface ConversationHubOptions {
  transport: ConversationTransport;
  workDir: string;
  newId?: () => string;
}

/** Owns every open WebUI conversation and lets several runs continue at once. */
export class ConversationHub {
  readonly #transport: ConversationTransport;
  readonly #newId: (() => string) | undefined;
  readonly #entries = new Map<string, HubEntry>();
  readonly #order: string[] = [];
  readonly #listeners = new Set<() => void>();
  #workDir: string;
  #activeKey = "";
  #draftSeq = 0;
  #state: ConversationHubState;

  constructor(options: ConversationHubOptions) {
    this.#transport = options.transport;
    this.#newId = options.newId;
    this.#workDir = options.workDir.trim();
    this.#state = this.#snapshot();
  }

  /** Immutable snapshot for `useSyncExternalStore`. */
  getState(): ConversationHubState {
    return this.#state;
  }

  /** Subscribes to tab/active/status changes. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Default workspace for new conversations. */
  setWorkDir(workDir: string): void {
    const next = workDir.trim();
    if (next === "" || next === this.#workDir) return;
    this.#workDir = next;
    this.#commit();
  }

  /** The currently active store, if one exists. */
  activeStore(): ConversationStore | undefined {
    return this.#entries.get(this.#activeKey)?.store;
  }

  /** The currently active session id, or empty while none exists. */
  activeSessionId(): string {
    return this.activeStore()?.getState().sessionId ?? "";
  }

  /** Finds an open or hidden store for one session id. */
  storeFor(sessionId: string): ConversationStore | undefined {
    for (const entry of this.#entries.values()) {
      if (
        entry.key === sessionId ||
        entry.store.getState().sessionId === sessionId
      ) {
        return entry.store;
      }
    }
    return undefined;
  }

  /** Opens (or re-activates) one persisted session as a tab. */
  async openSession(
    sessionId: string,
    workDir?: string,
  ): Promise<ConversationStore | undefined> {
    const id = sessionId.trim();
    if (id === "") return undefined;
    const existing = this.#entryForSession(id);
    if (existing !== undefined) {
      existing.open = true;
      this.#activeKey = existing.key;
      this.#commit();
      return existing.store;
    }
    const store = new ConversationStore({
      transport: this.#transport,
      workDir: (workDir ?? "").trim() || this.#workDir,
      ...(this.#newId === undefined ? {} : { newId: this.#newId }),
    });
    const entry: HubEntry = {
      key: id,
      store,
      workDir: store.getState().workDir,
      open: true,
      unsubscribe: () => {},
    };
    entry.unsubscribe = this.#track(entry);
    this.#entries.set(id, entry);
    this.#order.push(id);
    this.#activeKey = id;
    this.#commit();
    try {
      await store.resume(id);
    } catch (error) {
      // ConversationStore surfaces resume failures in its own error state;
      // an auth refusal swaps the composer for the password form. Keep the
      // tab so the user can retry with credentials.
      void error;
    }
    this.#commit();
    return store;
  }

  /**
   * Creates a new Core conversation in the target workspace. The store is
   * registered synchronously so the screen can render its empty hero, while
   * the Core mints the persisted session id asynchronously.
   */
  async newConversation(workDir?: string): Promise<string | undefined> {
    const target = (workDir ?? "").trim() || this.#workDir;
    if ((workDir ?? "").trim() !== "") this.#workDir = target;
    const store = new ConversationStore({
      transport: this.#transport,
      workDir: target,
      ...(this.#newId === undefined ? {} : { newId: this.#newId }),
    });
    const key = `draft:${++this.#draftSeq}`;
    const entry: HubEntry = {
      key,
      store,
      workDir: target,
      open: true,
      unsubscribe: () => {},
    };
    entry.unsubscribe = this.#track(entry);
    this.#entries.set(key, entry);
    this.#order.push(key);
    this.#activeKey = key;
    this.#commit();
    try {
      await store.startNew(target);
    } catch (error) {
      void error;
    }
    this.#commit();
    const sessionId = store.getState().sessionId;
    return sessionId === "" ? undefined : sessionId;
  }

  /** Activates an already-registered tab by key or session id. */
  select(sessionIdOrKey: string): boolean {
    const entry =
      this.#entries.get(sessionIdOrKey) ??
      this.#entryForSession(sessionIdOrKey);
    if (entry === undefined) return false;
    entry.open = true;
    this.#activeKey = entry.key;
    this.#commit();
    return true;
  }

  /** Hides a tab; an in-flight run continues in the background. */
  closeTab(sessionIdOrKey: string): void {
    const entry =
      this.#entries.get(sessionIdOrKey) ??
      this.#entryForSession(sessionIdOrKey);
    if (entry === undefined) return;
    entry.open = false;
    if (this.#activeKey === entry.key) {
      const next = this.#order.find((key) => {
        const candidate = this.#entries.get(key);
        return candidate !== undefined && candidate.open;
      });
      this.#activeKey = next ?? "";
    }
    this.#commit();
  }

  /** Removes and disposes the store for a deleted session. */
  removeSession(sessionId: string): void {
    const entry = this.#entryForSession(sessionId);
    if (entry === undefined) return;
    entry.unsubscribe();
    entry.store.dispose();
    this.#entries.delete(entry.key);
    const index = this.#order.indexOf(entry.key);
    if (index >= 0) this.#order.splice(index, 1);
    if (this.#activeKey === entry.key) {
      const next = this.#order.find((key) => {
        const candidate = this.#entries.get(key);
        return candidate !== undefined && candidate.open;
      });
      this.#activeKey = next ?? "";
    }
    this.#commit();
  }

  /** Disposes every store and listener at page teardown. */
  dispose(): void {
    for (const entry of this.#entries.values()) {
      entry.unsubscribe();
      entry.store.dispose();
    }
    this.#entries.clear();
    this.#order.length = 0;
    this.#listeners.clear();
  }

  #entryForSession(sessionId: string): HubEntry | undefined {
    const direct = this.#entries.get(sessionId);
    if (direct !== undefined) return direct;
    for (const entry of this.#entries.values()) {
      if (entry.store.getState().sessionId === sessionId) return entry;
    }
    return undefined;
  }

  #track(entry: HubEntry): () => void {
    return entry.store.subscribe(() => {
      const state = entry.store.getState();
      if (
        state.sessionId !== "" &&
        entry.key !== state.sessionId &&
        entry.key.startsWith("draft:")
      ) {
        const taken = this.#entries.get(state.sessionId);
        if (taken === undefined || taken === entry) {
          const wasActive = this.#activeKey === entry.key;
          this.#entries.delete(entry.key);
          const orderIndex = this.#order.indexOf(entry.key);
          if (orderIndex >= 0) this.#order[orderIndex] = state.sessionId;
          entry.key = state.sessionId;
          this.#entries.set(entry.key, entry);
          if (wasActive) this.#activeKey = entry.key;
        }
      }
      if (entry.workDir !== state.workDir && state.workDir !== "") {
        entry.workDir = state.workDir;
      }
      this.#commit();
    });
  }

  #snapshot(): ConversationHubState {
    const tabs: ConversationHubTab[] = [];
    const runningSessionIds: string[] = [];
    for (const key of this.#order) {
      const entry = this.#entries.get(key);
      if (entry === undefined) continue;
      const state = entry.store.getState();
      const sessionId = state.sessionId;
      const running = state.phase === "running";
      if (
        running &&
        sessionId !== "" &&
        !runningSessionIds.includes(sessionId)
      ) {
        runningSessionIds.push(sessionId);
      }
      if (!entry.open) continue;
      tabs.push({
        key: entry.key,
        sessionId,
        workDir: entry.workDir,
        title: tabTitle(state),
        phase: state.phase,
        running,
        decisions: state.decisions.length,
        error: state.error,
        active: entry.key === this.#activeKey,
      });
    }
    const active = this.#entries.get(this.#activeKey);
    return {
      activeKey: this.#activeKey,
      activeSessionId: active?.store.getState().sessionId ?? "",
      workDir: this.#workDir,
      tabs,
      runningSessionIds,
    };
  }

  #commit(): void {
    const next = this.#snapshot();
    if (sameHubState(this.#state, next)) return;
    this.#state = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // A subscriber failure must not break other projections.
      }
    }
  }
}

function tabTitle(state: ConversationState): string {
  for (const row of state.transcript.rows) {
    if (row.kind !== "user_text") continue;
    const text = row.text.trim().replace(/\s+/g, " ");
    if (text === "") continue;
    return text.length > 28 ? `${text.slice(0, 27)}…` : text;
  }
  if (state.sessionId !== "") return state.sessionId.slice(0, 8);
  return "New session";
}

function sameHubState(
  left: ConversationHubState,
  right: ConversationHubState,
): boolean {
  if (
    left.activeKey !== right.activeKey ||
    left.activeSessionId !== right.activeSessionId ||
    left.workDir !== right.workDir ||
    left.runningSessionIds.length !== right.runningSessionIds.length ||
    left.tabs.length !== right.tabs.length
  ) {
    return false;
  }
  for (let index = 0; index < left.runningSessionIds.length; index++) {
    if (left.runningSessionIds[index] !== right.runningSessionIds[index]) {
      return false;
    }
  }
  for (let index = 0; index < left.tabs.length; index++) {
    const a = left.tabs[index];
    const b = right.tabs[index];
    if (
      a.key !== b.key ||
      a.sessionId !== b.sessionId ||
      a.workDir !== b.workDir ||
      a.title !== b.title ||
      a.phase !== b.phase ||
      a.running !== b.running ||
      a.decisions !== b.decisions ||
      a.error !== b.error ||
      a.active !== b.active
    ) {
      return false;
    }
  }
  return true;
}
