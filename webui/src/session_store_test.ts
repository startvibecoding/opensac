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
  entries: CoreSessionListEntry[] = [];
  /** When set, every call is refused the way an authenticated Core refuses. */
  refuseWith = "";
  failListWith = "";

  async listSessions(): Promise<CoreSessionListEntry[]> {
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
