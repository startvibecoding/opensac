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
  title?: string;
  /** The Core project assignment, when one exists. */
  projectId?: string;
  /** Whether the session is pinned in Core metadata. */
  pinned?: boolean;
  /** Canonical execution state projected by the Core, when available. */
  execution?: {
    state: string;
    running: boolean;
    busy: boolean;
  };
}

/** One Core project group. */
export interface ProjectRow {
  id: string;
  name: string;
  sessionCount?: number;
}

/** Everything the sidebar renders. */
export interface SessionListState {
  rows: SessionRow[];
  /** Core project groups. */
  projects: ProjectRow[];
  /** The session the conversation screen shows; empty for a brand-new one. */
  activeSessionId: string;
  /** The workspace directory new sessions are created in. */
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
  /** Optional all-workspace listing; present on the real Core client. */
  listAllSessions?(): Promise<CoreSessionListEntry[]>;
  /** Optional Core project-group projection. */
  listProjects?(): Promise<ProjectRow[]>;
  createProject?(name: string): Promise<ProjectRow>;
  renameProject?(id: string, name: string): Promise<ProjectRow>;
  deleteProject?(id: string): Promise<void>;
  setSessionMeta?(
    sessionId: string,
    patch: { pinned?: boolean; projectId?: string | null },
  ): Promise<{ pinned: boolean; projectId: string | null; updatedAt: string }>;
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
      projects: [],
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

  /**
   * Changes the workspace new sessions start in without clearing the current
   * list or selection. All-workspace listings keep every project visible.
   */
  setDefaultWorkDir(workDir: string): void {
    const next = workDir.trim();
    if (next === "") return;
    this.#workDir = next;
    if (next !== this.#state.workDir) this.#commit({ workDir: next });
  }

  /** Re-reads the persisted sessions from the Core. */
  async refresh(): Promise<void> {
    const seq = ++this.#refreshSeq;
    const workDir = this.#workDir;
    this.#commit({ loading: true });
    try {
      const entries =
        this.#transport.listAllSessions !== undefined
          ? await this.#transport.listAllSessions()
          : await this.#transport.listSessions(workDir);
      if (seq !== this.#refreshSeq) return;
      let projects = this.#state.projects;
      if (this.#transport.listProjects !== undefined) {
        try {
          projects = await this.#transport.listProjects();
        } catch {
          projects = this.#state.projects;
        }
      }
      if (seq !== this.#refreshSeq) return;
      this.#commit({
        rows: entries.map(toSessionRow),
        projects,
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

  /** Creates a Core project group and refreshes the projection. */
  async createProject(name: string): Promise<void> {
    if (this.#transport.createProject === undefined) {
      this.#commit({
        error: "project management is not available on this Core",
      });
      return;
    }
    try {
      await this.#transport.createProject(name.trim());
      await this.refresh();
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

  /** Renames one Core project group. */
  async renameProject(id: string, name: string): Promise<void> {
    if (this.#transport.renameProject === undefined) {
      this.#commit({
        error: "project management is not available on this Core",
      });
      return;
    }
    try {
      await this.#transport.renameProject(id, name.trim());
      await this.refresh();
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

  /** Deletes one Core project group; assigned sessions become ungrouped. */
  async deleteProject(id: string): Promise<void> {
    if (this.#transport.deleteProject === undefined) {
      this.#commit({
        error: "project management is not available on this Core",
      });
      return;
    }
    try {
      await this.#transport.deleteProject(id);
      await this.refresh();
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

  /** Moves/pins one persisted session through Core metadata. */
  async setSessionMeta(
    sessionId: string,
    patch: { pinned?: boolean; projectId?: string | null },
  ): Promise<void> {
    if (this.#transport.setSessionMeta === undefined) {
      this.#commit({ error: "session metadata is not available on this Core" });
      return;
    }
    try {
      const result = await this.#transport.setSessionMeta(sessionId, patch);
      const projectId = result.projectId ?? undefined;
      this.#commit({
        rows: this.#state.rows.map((row) =>
          row.sessionId === sessionId
            ? {
                ...row,
                ...(patch.pinned === undefined
                  ? {}
                  : { pinned: result.pinned }),
                projectId: projectId === "" ? undefined : projectId,
              }
            : row,
        ),
        error: "",
      });
      await this.refresh();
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
    ...(typeof entry.title === "string" && entry.title !== ""
      ? { title: entry.title }
      : {}),
    ...(typeof entry.projectId === "string" && entry.projectId !== ""
      ? { projectId: entry.projectId }
      : {}),
    ...(entry.pinned === true ? { pinned: true } : {}),
    ...(entry.execution === undefined
      ? {}
      : {
          execution: {
            state: entry.execution.state ?? "",
            running: entry.execution.running === true,
            busy: entry.execution.busy === true,
          },
        }),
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
