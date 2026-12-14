// Per-session JSONL content store and legacy SQLite transcript migration.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import { closeAll } from "../db/mod.ts";
import {
  ConversationTurnDAO,
  SessionContentStateDAO,
  SessionDAO,
} from "../dao/mod.ts";
import { createUserMessage } from "../provider/types.ts";
import {
  appendSessionContentTx,
  createManager,
  deleteSession,
  listAllDetailed,
  openByIDExact,
  openRootDB,
  readCommittedSessionContent,
  readSessionContentFile,
  readSessionDisplayState,
  resetDatabase,
  sessionContentDir,
  sessionContentPath,
  sessionUsesJsonlContent,
  withSearch,
} from "./mod.ts";
import { test } from "#testing";

function tempDir(): string {
  return nodeRuntime.makeTempDirSync({ prefix: "opensac-content-" });
}

function cleanup(dir: string): void {
  closeAll();
  try {
    nodeRuntime.removeSync(dir, { recursive: true });
  } catch {
    // best-effort cleanup
  }
}

function countRows(sql: string, ...params: (string | number)[]): number {
  return Number(
    openRootDB(path.join(tempRoot, "sessions")).db!.get<{ n: number }>(
      sql,
      ...params,
    )?.n ?? 0,
  );
}

// Kept per test callback instead of module state: only helpers below receive it.
let tempRoot = "";

function withSessionDir(fn: (sessionDir: string) => void): void {
  const dir = tempDir();
  tempRoot = dir;
  const sessionDir = path.join(dir, "sessions");
  try {
    fn(sessionDir);
  } finally {
    cleanup(dir);
  }
}

test("new sessions write transcript payload to per-session JSONL, not SQLite", () => {
  withSessionDir((sessionDir) => {
    const manager = createManager("/tmp/split", sessionDir);
    manager.initWithID("split-session");
    manager.appendMessage(createUserMessage("hello needle"));
    manager.appendSessionTitle("Split Title", "manual");

    const file = sessionContentPath(sessionDir, "split-session");
    assert(nodeRuntime.statSync(file).size > 0, "content file must exist");
    const lines = new TextDecoder()
      .decode(nodeRuntime.readFileSync(file))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assertEquals(
      lines.map((line) => line.seq),
      [1, 2, 3],
    );
    assertEquals(lines[1].kind, "message");
    assertEquals(
      (lines[1].payload as { message: { content: string } }).message.content,
      "hello needle",
    );
    assert(
      !JSON.stringify(lines).includes("entries"),
      "JSONL carries the session entry payload directly",
    );

    const db = openRootDB(sessionDir).db!;
    assertEquals(countRows("SELECT COUNT(*) AS n FROM entries"), 0);
    assertEquals(
      new SessionDAO(db).header("sessions", "split-session")?.cwd,
      "/tmp/split",
    );
    assertEquals(
      db.get<{ content_store: string }>(
        "SELECT content_store FROM sessions WHERE id = ?",
        "split-session",
      )?.content_store,
      "event_store",
    );
    const state = new SessionContentStateDAO(null).state(db, "split-session");
    assert(state !== undefined);
    assertEquals(state!.seq, 3);
    assertEquals(state!.messageCount, 1);
    assert(state!.byteSize > 0);
    assertEquals(
      readSessionDisplayState(db, "split-session").title,
      "Split Title",
    );
    assertEquals(
      readSessionDisplayState(db, "split-session").preview,
      "hello needle",
    );
    assertEquals(
      new SessionContentStateDAO(null)
        .projections(db, "split-session")
        .map((row) => row.type),
      ["session", "message", "session_info"],
    );

    const reopened = openByIDExact(sessionDir, "split-session");
    assertEquals(reopened.getMessages().length, 1);
    assertEquals(reopened.getMessages()[0].content, "hello needle");
    assertEquals(reopened.entries.length, 2);

    const found = listAllDetailed(sessionDir, [withSearch("needle")]);
    assertEquals(found.length, 1);
    assertEquals(found[0].id, "split-session");
    const foundTitle = listAllDetailed(sessionDir, [withSearch("Split Title")]);
    assertEquals(foundTitle.length, 1);
    assertEquals(foundTitle[0].name, "Split Title");

    deleteSession(manager.getFile(), sessionDir);
    assertThrows(() =>
      nodeRuntime.statSync(sessionContentDir(sessionDir, "split-session")),
    );
  });
});

test("rolled-back transaction leaves an ignored JSONL tail that the next write truncates", () => {
  withSessionDir((sessionDir) => {
    const manager = createManager("/tmp/rollback", sessionDir);
    manager.initWithID("rollback-session");
    const firstId = manager.appendMessage(createUserMessage("kept"));
    const stateBefore = new SessionContentStateDAO(null).state(
      openRootDB(sessionDir).db!,
      "rollback-session",
    )!;
    const orphanId = "orphan-entry";
    assertThrows(() => {
      const db = openRootDB(sessionDir);
      db.runInTx((tx) => {
        appendSessionContentTx(tx, sessionDir, "rollback-session", [
          {
            id: orphanId,
            type: "message",
            parentId: firstId,
            timestamp: new Date().toISOString(),
            data: JSON.stringify({
              type: "message",
              id: orphanId,
              parentId: firstId,
              timestamp: new Date().toISOString(),
              message: createUserMessage("orphan"),
            }),
          },
        ]);
        throw new Error("rolled back");
      });
    });

    // The physical file has the orphan line, but readers stop at the SQLite
    // committed byte boundary and never expose it.
    const file = sessionContentPath(sessionDir, "rollback-session");
    assert(nodeRuntime.statSync(file).size > stateBefore.byteSize);
    const committed = readCommittedSessionContent(
      openRootDB(sessionDir).db!,
      sessionDir,
      "rollback-session",
    );
    assert(committed !== null);
    assertEquals(committed!.length, 2);
    assertEquals(
      committed!.some((entry) => entry.id === orphanId),
      false,
    );

    // A later write truncates the uncommitted tail and appends cleanly.
    manager.appendMessage(createUserMessage("after rollback"));
    const reopened = openByIDExact(sessionDir, "rollback-session");
    assertEquals(
      reopened.getMessages().map((message) => message.content),
      ["kept", "after rollback"],
    );
    const lines = new TextDecoder()
      .decode(nodeRuntime.readFileSync(file))
      .trim()
      .split("\n");
    assertEquals(
      lines.length,
      3,
      "header + kept + new message, orphan removed",
    );
    assertEquals(
      lines.some((line) => line.includes(orphanId)),
      false,
    );
  });
});

test("migration exports legacy SQLite entries, remaps turns, and clears payload rows", () => {
  withSessionDir((sessionDir) => {
    const db = openRootDB(sessionDir);
    const now = "2026-01-01T00:00:00.000Z";
    new SessionDAO(db.db).insertSession(
      db.db!,
      "sessions",
      "legacy-session",
      "/tmp/legacy",
      now,
      "",
      3,
      "local",
      "",
      0,
      0,
      "",
      "",
    );
    // A second, unrelated session's entries make the old rows carry a global
    // AUTOINCREMENT seq that is not the session's per-file sequence.
    new SessionDAO(db.db).insertSession(
      db.db!,
      "sessions",
      "other-session",
      "/tmp/other",
      now,
      "",
      3,
      "local",
      "",
      0,
      0,
      "",
      "",
    );
    const dao = new ConversationTurnDAO(null);
    const add = (
      sessionId: string,
      id: string,
      type: string,
      parentId: string | null,
      payload: Record<string, unknown>,
    ): number =>
      dao.appendEntry(db.db!, {
        seq: 0,
        sessionId,
        id,
        type,
        parentId,
        timestamp: now,
        data: JSON.stringify({
          type,
          id,
          parentId,
          timestamp: now,
          ...payload,
        }),
      });
    add("other-session", "other-1", "message", null, {
      message: createUserMessage("unrelated"),
    });
    add("legacy-session", "header", "session", null, {});
    const startSeq = add(
      "legacy-session",
      "turn-start",
      "turn_start",
      "header",
      {
        turnId: "turn-1",
        intentId: "intent-1",
        runId: "run-legacy",
      },
    );
    add("legacy-session", "legacy-user", "message", "turn-start", {
      message: createUserMessage("legacy question"),
    });
    add("legacy-session", "legacy-assistant", "message", "legacy-user", {
      message: {
        role: "assistant",
        content: "legacy answer",
        timestamp: now,
      },
    });
    const endSeq = add(
      "legacy-session",
      "turn-end",
      "turn_end",
      "legacy-assistant",
      {
        turnId: "turn-1",
        runId: "run-legacy",
        status: "completed",
      },
    );
    dao.insert(db.db!, {
      id: "turn-1",
      sessionId: "legacy-session",
      intentId: "intent-1",
      runId: "",
      kind: "conversation",
      status: "completed",
      startSeq,
      endSeq,
      startedAt: now,
      endedAt: now,
    });
    db.db!.run(
      `UPDATE sessions SET content_store = 'sqlite' WHERE id = 'legacy-session'`,
    );
    db.db!.run(`DELETE FROM session_content_state`);
    db.db!.run(`DELETE FROM session_display_projection`);
    db.db!.run(`DELETE FROM session_event_projections`);
    db.db!.run(`DELETE FROM schema_migrations WHERE version = 44`);
    closeAll();

    const reopenedDb = openRootDB(sessionDir).db!;
    assert(
      sessionUsesJsonlContent(reopenedDb, "legacy-session"),
      "migration must seed content state",
    );
    assertEquals(
      reopenedDb.get<{ content_store: string }>(
        "SELECT content_store FROM sessions WHERE id = 'legacy-session'",
      )?.content_store,
      "event_store",
    );
    assertEquals(
      Number(
        reopenedDb.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM entries WHERE session_id = 'legacy-session'",
        )?.n ?? 0,
      ),
      0,
    );
    const file = sessionContentPath(sessionDir, "legacy-session");
    const entries = readSessionContentFile(sessionDir, "legacy-session");
    assertEquals(
      entries.map((entry) => entry.seq),
      [1, 2, 3, 4, 5],
    );
    assertEquals(entries[2].id, "legacy-user");
    assertEquals(
      new TextDecoder()
        .decode(nodeRuntime.readFileSync(file))
        .includes('"legacy question"'),
      true,
    );

    const turn = reopenedDb.get<{
      start_seq: number;
      end_seq: number;
      run_id: string;
    }>(
      `SELECT start_seq, end_seq, run_id FROM conversation_turns WHERE id = 'turn-1'`,
    );
    // The old global seq values (offset by the other session's row) are
    // translated to this session's JSONL sequence, and the turn marker payload
    // carries the run identity into the control-plane row.
    assertEquals(turn?.start_seq, 2);
    assertEquals(turn?.end_seq, 5);
    assertEquals(turn?.run_id, "run-legacy");
    assertEquals(
      openByIDExact(sessionDir, "legacy-session")
        .getMessages()
        .map((m) => m.content),
      ["legacy question", "legacy answer"],
    );
  });
});

test("database reset archives the per-session content store with sessions.db", () => {
  withSessionDir((sessionDir) => {
    const manager = createManager("/tmp/reset", sessionDir);
    manager.initWithID("reset-session");
    manager.appendMessage(createUserMessage("kept in archive"));
    const contentDir = sessionContentDir(sessionDir, "reset-session");
    assert(nodeRuntime.statSync(contentDir));
    const contentRoot = path.join(sessionDir, "event-store");
    const report = resetDatabase(sessionDir);
    assert(report.archived.some((item) => item.from === contentRoot));
    assertThrows(() => nodeRuntime.statSync(contentDir));
    assert(
      report.archived.some(
        (item) =>
          item.to === `${report.databaseBackup}.event-store` &&
          nodeRuntime.statSync(item.to),
      ),
    );
  });
});
