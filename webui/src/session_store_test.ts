// Tests for the session-list store (W4).
//
// The store's contract is that it projects the Core's session lifecycle and
// invents nothing: listing, opening, and deleting are Core calls, and a
// brand-new conversation is a selection state rather than a write (the Core mints
// the persisted identity when the first prompt is accepted).

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { test } from "#testing";
import {
  SessionListStore,
  type SessionListTransport,
} from "./session-store.ts";
import type { CoreSessionListEntry } from "./core-client.ts";

/** A transport that records what the store asked of it. */
class FakeSessionTransport implements SessionListTransport {
  opened: string[] = [];
  deleted: string[] = [];
  forkSession?: (sessionId: string) => Promise<{ sessionId: string }>;
  entries: CoreSessionListEntry[] = [];
  /** When set, every call is refused the way an authenticated Core refuses. */
  refuseWith = "";
  failListWith = "";
  listedDirs: string[] = [];

  async listSessions(workDir?: string): Promise<CoreSessionListEntry[]> {
    if (workDir !== undefined) this.listedDirs.push(workDir);
    if (this.failListWith !== "") {
      throw new Error(
        `core rpc session.listPersisted failed: ${this.failListWith}`,
      );
    }
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    return this.entries;
  }

  async openSession(sessionId: string): Promise<void> {
    this.opened.push(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deleted.push(sessionId);
  }
}

function entry(
  sessionId: string,
  preview: string,
  messageCount = 2,
): CoreSessionListEntry {
  return {
    sessionId,
    workDir: "/work",
    modTime: "2026-10-15T10:00:00.000Z",
    messageCount,
    preview,
  };
}

test("the session store projects the Core's persisted rows", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [
    entry("session-1", "first"),
    entry("session-2", "second"),
  ];
  const store = new SessionListStore({ transport, workDir: "/work" });
  await store.refresh();
  assertEquals(
    store.getState().rows.map((row) => [row.sessionId, row.preview]),
    [
      ["session-1", "first"],
      ["session-2", "second"],
    ],
  );
  assertEquals(store.getState().loading, false);
  assertEquals(store.getState().error, "");
});

test("selecting a session records the selection without a write", () => {
  const transport = new FakeSessionTransport();
  const store = new SessionListStore({ transport, workDir: "/work" });
  store.select("session-9");
  assertEquals(store.getState().activeSessionId, "session-9");
  store.selectNew();
  assertEquals(store.getState().activeSessionId, "");
  // The store never creates a session: only the Core mints the identity.
  assertEquals(transport.opened, []);
});

test("deleting a session goes through the Core and clears the selection", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [
    entry("session-1", "first"),
    entry("session-2", "second"),
  ];
  const store = new SessionListStore({ transport, workDir: "/work" });
  await store.refresh();
  store.select("session-1");
  await store.remove("session-1");
  assertEquals(transport.deleted, ["session-1"]);
  assertEquals(
    store.getState().rows.map((row) => row.sessionId),
    ["session-2"],
  );
  // Deleting the selected session falls back to a new conversation rather than
  // pointing the screen at an identity that no longer exists.
  assertEquals(store.getState().activeSessionId, "");
});

test("a refused list is a password prompt, not a failure", async () => {
  const transport = new FakeSessionTransport();
  transport.refuseWith = "401";
  const store = new SessionListStore({ transport, workDir: "/work" });
  await store.refresh();
  assertEquals(store.getState().needsPassword, true);
  assertEquals(store.getState().error, "");
  assertEquals(store.getState().rows, []);
});

test("a failed delete is reported and keeps the row", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [entry("session-1", "first")];
  const store = new SessionListStore({ transport, workDir: "/work" });
  await store.refresh();
  transport.failListWith = "";
  const failing = new SessionListStore({ transport, workDir: "/work" });
  await failing.refresh();
  // A transport whose delete throws: the row must survive so the user can retry.
  const broken: SessionListTransport = {
    listSessions: async () => transport.entries,
    openSession: async () => {},
    deleteSession: async () => {
      throw new Error("session delete failed: busy");
    },
  };
  const store2 = new SessionListStore({ transport: broken, workDir: "/work" });
  await store2.refresh();
  await store2.remove("session-1");
  assertEquals(store2.getState().rows.length, 1);
  assert(store2.getState().error.includes("busy"));
});

test("subscribers hear every projection change", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [entry("session-1", "first")];
  const store = new SessionListStore({ transport, workDir: "/work" });
  let notified = 0;
  const unsubscribe = store.subscribe(() => {
    notified += 1;
  });
  await store.refresh();
  store.select("session-1");
  unsubscribe();
  store.selectNew();
  assert(notified >= 2);
  // After unsubscribing the store stays usable; only notifications stop.
  assertEquals(store.getState().activeSessionId, "");
});

test("forking a session goes through the Core and selects the child branch", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [entry("session-1", "first")];
  transport.forkSession = async (sessionId: string) => {
    assertEquals(sessionId, "session-1");
    transport.entries = [
      ...transport.entries,
      entry("session-fork", "first (fork)"),
    ];
    return { sessionId: "session-fork" };
  };
  const store = new SessionListStore({ transport, workDir: "/work" });
  await store.refresh();
  store.select("session-1");
  await store.fork("session-1");
  assertEquals(store.getState().activeSessionId, "session-fork");
  assertEquals(
    store.getState().rows.map((row) => row.sessionId),
    ["session-1", "session-fork"],
  );
  assertEquals(store.getState().error, "");
});

test("forking reports an unavailable Core surface or auth refusal", async () => {
  const missing = new FakeSessionTransport();
  const store = new SessionListStore({ transport: missing, workDir: "/work" });
  await store.fork("session-1");
  assertEquals(
    store.getState().error,
    "session fork is not available on this Core",
  );

  const refused = new FakeSessionTransport();
  refused.forkSession = async () => {
    throw new Error("core rpc failed: HTTP 401");
  };
  const authenticated = new SessionListStore({
    transport: refused,
    workDir: "/work",
  });
  await authenticated.fork("session-1");
  assertEquals(authenticated.getState().needsPassword, true);
  assertEquals(authenticated.getState().error, "");
});

test("switching the workspace clears the selection and lists the new directory", async () => {
  const transport = new FakeSessionTransport();
  transport.entries = [entry("session-1", "old")];
  const store = new SessionListStore({ transport, workDir: "/old" });
  await store.refresh();
  store.select("session-1");
  transport.entries = [entry("session-2", "new")];
  await store.setWorkDir("/new");
  assertEquals(transport.listedDirs, ["/old", "/new"]);
  assertEquals(store.getState().workDir, "/new");
  assertEquals(store.getState().activeSessionId, "");
  assertEquals(
    store.getState().rows.map((row) => row.sessionId),
    ["session-2"],
  );
});

test("all-workspace listings, projects, and session metadata project through the Core", async () => {
  const transport = new FakeSessionTransport();
  const projectRows: Array<{ id: string; name: string }> = [];
  const metas = new Map<
    string,
    { pinned: boolean; projectId: string | null; updatedAt: string }
  >();
  const allEntries: CoreSessionListEntry[] = [
    { ...entry("session-a", "first"), workDir: "/project-a" },
    { ...entry("session-b", "second"), workDir: "/project-b" },
  ];
  let allCalls = 0;
  const multi: SessionListTransport = {
    listSessions: (workDir) => transport.listSessions(workDir),
    async listAllSessions() {
      allCalls += 1;
      return allEntries.map((row) => {
        const meta = metas.get(row.sessionId);
        return {
          ...row,
          ...(meta?.projectId ? { projectId: meta.projectId } : {}),
          ...(meta?.pinned ? { pinned: true } : {}),
        };
      });
    },
    async listProjects() {
      return projectRows;
    },
    async createProject(name) {
      const project = { id: `project-${projectRows.length + 1}`, name };
      projectRows.push(project);
      return project;
    },
    async renameProject(id, name) {
      const project = projectRows.find((row) => row.id === id)!;
      project.name = name;
      return project;
    },
    async deleteProject(id) {
      const index = projectRows.findIndex((row) => row.id === id);
      if (index >= 0) projectRows.splice(index, 1);
      for (const [sessionId, meta] of metas) {
        if (meta.projectId === id) {
          metas.set(sessionId, { ...meta, projectId: null });
        }
      }
    },
    async setSessionMeta(sessionId, patch) {
      const current = metas.get(sessionId) ?? {
        pinned: false,
        projectId: null,
        updatedAt: "2026-10-15T10:00:00.000Z",
      };
      const next = {
        pinned: patch.pinned ?? current.pinned,
        projectId:
          patch.projectId === undefined ? current.projectId : patch.projectId,
        updatedAt: "2026-10-15T11:00:00.000Z",
      };
      metas.set(sessionId, next);
      return next;
    },
    async openSession(sessionId) {
      await transport.openSession(sessionId);
    },
    async deleteSession(sessionId) {
      await transport.deleteSession(sessionId);
    },
  };
  const store = new SessionListStore({
    transport: multi,
    workDir: "/project-a",
  });
  await store.refresh();
  assertEquals(allCalls, 1);
  assertEquals(
    store.getState().rows.map((row) => row.workDir),
    ["/project-a", "/project-b"],
  );
  await store.createProject("Alpha");
  await store.createProject("Beta");
  assertEquals(
    store.getState().projects.map((row) => row.name),
    ["Alpha", "Beta"],
  );
  const alpha = store.getState().projects[0]!;
  const beta = store.getState().projects[1]!;
  await store.setSessionMeta("session-a", {
    projectId: alpha.id,
    pinned: true,
  });
  assertEquals(store.getState().rows[0]?.projectId, alpha.id);
  assertEquals(store.getState().rows[0]?.pinned, true);
  await store.renameProject(beta.id, "Beta renamed");
  assertEquals(store.getState().projects[1]?.name, "Beta renamed");
  store.select("session-b");
  store.setDefaultWorkDir("/project-b");
  assertEquals(store.getState().activeSessionId, "session-b");
  assertEquals(store.getState().rows.length, 2);
  assertEquals(store.getState().workDir, "/project-b");
  await store.deleteProject(alpha.id);
  assertEquals(
    store.getState().projects.map((row) => row.name),
    ["Beta renamed"],
  );
  assertEquals(store.getState().rows[0]?.projectId, undefined);
  assert(store.getState().rows[0]?.pinned === true);
});
