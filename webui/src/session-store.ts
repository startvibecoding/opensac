// The React-free session-list store (W4).
//
// The sidebar needs the same discipline the conversation screen has
// (proposal §12.2 point 2): transport → store → screen, one direction, and every
// mutable fact owned here. It knows only the Core protocol, so it stays a
// projection: it lists persisted sessions, opens one, and deletes one through
// `session.listPersisted` / `session.open` / `session.delete`, which are the
// Core-owned session lifecycle. Nothing is invented locally, and no session row
// is cached beyond what the Core last projected.
//
// The selected session is the shell's single source of truth for which
// conversation the screen shows; the conversation store is told to resume it.

import type { CoreSessionListEntry } from "./core-client.ts";

/** One session row as the sidebar renders it. */
export interface SessionRow {
  sessionId: string;
  workDir: string;
  /** ISO timestamp of the session's last activity. */
  modTime: string;
  messageCount: number;
  preview: string;
}

/** Everything the sidebar renders. */
export interface SessionListState {
  rows: SessionRow[];
  /** The session the conversation screen shows; empty for a brand-new one. */
  activeSessionId: string;
  /** The workspace directory the listed sessions belong to. */
  workDir: string;
  /** True while a Core call is in flight. */
  loading: boolean;
  /** Last error, surfaced as a system row. */
  error: string;
  /**
   * True once the Core has refused a call for want of credentials. The sidebar
   * keeps rendering (an empty list) and the screen swaps in the password form.
   */
  needsPassword: boolean;
}

/** The store's transport surface (a `CoreClient` satisfies it). */
export interface SessionListTransport {
  listSessions(workDir?: string): Promise<CoreSessionListEntry[]>;
  openSession(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  /** Optional additive Core fork surface; absent means fork is unavailable. */
  forkSession?(sessionId: string): Promise<{ sessionId: string }>;
}

/** Options for {@link SessionListStore}. */
export interface SessionListStoreOptions {
  transport: SessionListTransport;
  /** The work directory whose sessions are listed. */
  workDir: string;
}

/**
 * Owns the session list: what exists, which one is selected, and the two
 * mutations the Core allows on a session identity (open and delete).
 */
export class SessionListStore {
  readonly #transport: SessionListTransport;
  #workDir: string;
  readonly #listeners = new Set<() => void>();
  #state: SessionListState;
  #snapshot: SessionListState;
  #refreshSeq = 0;

  constructor(options: SessionListStoreOptions) {
    this.#transport = options.transport;
    this.#workDir = options.workDir;
    this.#state = {
      rows: [],
      activeSessionId: "",
      workDir: options.workDir,
      loading: false,
      error: "",
      needsPassword: false,
    };
    this.#snapshot = this.#state;
  }

  /** The current immutable snapshot. */
  getState(): SessionListState {
    return this.#snapshot;
  }

  /** Subscribes to changes; returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** The workspace directory whose sessions are currently listed. */
  get workDir(): string {
    return this.#workDir;
  }

  /**
   * Switches the workspace directory, clears the old selection, and re-reads
   * the sessions the Core persisted for the new directory.
   */
  async setWorkDir(workDir: string): Promise<void> {
    const next = workDir.trim();
    if (next === "" || next === this.#workDir) return;
    this.#workDir = next;
    this.#commit({
      workDir: next,
      activeSessionId: "",
      rows: [],
      error: "",
    });
    await this.refresh();
  }

  /** Re-reads the persisted sessions from the Core. */
  async refresh(): Promise<void> {
    const seq = ++this.#refreshSeq;
    const workDir = this.#workDir;
    this.#commit({ loading: true });
    try {
      const entries = await this.#transport.listSessions(workDir);
      if (seq !== this.#refreshSeq) return;
      this.#commit({
        rows: entries.map(toSessionRow),
        loading: false,
        error: "",
        needsPassword: false,
      });
    } catch (error) {
      if (seq !== this.#refreshSeq) return;
      // A refused call means the Core wants a password; anything else is a
      // projection failure the sidebar reports without losing the list it has.
      if (isAuthError(error)) {
        this.#commit({ loading: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Marks one session as the selected one (the conversation resumes it). */
  select(sessionId: string): void {
    if (sessionId === this.#state.activeSessionId) return;
    this.#commit({ activeSessionId: sessionId });
  }

  /**
   * Marks the conversation as a brand-new session.
   *
   * Nothing is created here: the Core mints the persisted identity when the
   * first prompt of the new conversation is accepted, so "new session" is a
   * selection state, not a write.
   */
  selectNew(): void {
    this.#commit({ activeSessionId: "" });
  }

  /** Removes one persisted session through the Core's lifecycle. */
  async remove(sessionId: string): Promise<void> {
    try {
      await this.#transport.deleteSession(sessionId);
    } catch (error) {
      this.#commit({
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.#commit({
      rows: this.#state.rows.filter((row) => row.sessionId !== sessionId),
      error: "",
      // Deleting the selected session falls back to a new conversation rather
      // than leaving the screen pointed at an identity that no longer exists.
      ...(this.#state.activeSessionId === sessionId
        ? { activeSessionId: "" }
        : {}),
    });
  }

  /**
   * Forks one session through the Core, refreshes the list, and selects the
   * child branch the Core minted. A Core without `session.fork` is a no-op
   * error rather than a local history copy.
   */
  async fork(sessionId: string): Promise<void> {
    if (this.#transport.forkSession === undefined) {
      this.#commit({ error: "session fork is not available on this Core" });
      return;
    }
    try {
      const child = await this.#transport.forkSession(sessionId);
      await this.refresh();
      if (typeof child?.sessionId === "string" && child.sessionId !== "") {
        this.select(child.sessionId);
      }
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

  /** Applies a patch and notifies subscribers. */
  #commit(patch: Partial<SessionListState>): void {
    this.#state = { ...this.#state, ...patch };
    this.#snapshot = this.#state;
    for (const listener of this.#listeners) listener();
  }
}

/** Projects one Core entry as a sidebar row. */
export function toSessionRow(entry: CoreSessionListEntry): SessionRow {
  return {
    sessionId: entry.sessionId,
    workDir: entry.workDir ?? "",
    modTime: entry.modTime ?? "",
    messageCount:
      typeof entry.messageCount === "number" ? entry.messageCount : 0,
    preview: entry.preview ?? "",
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
