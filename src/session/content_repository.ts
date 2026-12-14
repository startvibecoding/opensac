// Transactional bridge between the SQLite control plane and the per-session
// JSONL content store.
//
// The SQLite write transaction owns the commit decision: a JSONL append is
// flushed before the SQLite changes commit, and only the committed byte/seq
// boundary recorded in `session_content_state` is visible to readers. If the
// SQLite transaction rolls back, the extra JSONL tail is ignored and the next
// writer truncates it at the committed boundary.

import type { DB } from "../db/mod.ts";
import type { Tx } from "../dao/mod.ts";
import {
  SessionContentStateDAO,
  SessionDAO,
  type SessionDisplayProjectionRecord,
  type SessionEventProjectionRecord,
} from "../dao/mod.ts";
import * as path from "../compat/path.ts";
import { entrySession } from "./entry.ts";
import {
  applyEntryToDisplay,
  appendSessionContentFile,
  emptyDisplayState,
  readSessionContentFile,
  type ContentEntryInput,
  type ContentEntryRecord,
  type SessionDisplayState,
} from "./content_store.ts";
import { getEntryMetadata } from "./replay.ts";

export interface AppendContentEntry {
  id: string;
  type: string;
  parentId: string | null;
  timestamp: string;
  data: string;
}

/** Derives the session root directory from the open root database path. */
export function sessionDirFromDB(db: DB): string {
  if (db.path === "" || db.path === ":memory:") {
    throw new Error(
      "session content store requires a file-backed root database",
    );
  }
  return path.dirname(db.path);
}

function projectionRunAndTurn(input: AppendContentEntry): {
  runId: string;
  turnId: string;
} {
  if (input.type !== "turn_start" && input.type !== "turn_end") {
    return { runId: "", turnId: "" };
  }
  try {
    const parsed = JSON.parse(input.data) as {
      runId?: unknown;
      turnId?: unknown;
    };
    return {
      runId: typeof parsed.runId === "string" ? parsed.runId : "",
      turnId: typeof parsed.turnId === "string" ? parsed.turnId : "",
    };
  } catch {
    return { runId: "", turnId: "" };
  }
}

function toDisplayRecord(
  sessionId: string,
  display: SessionDisplayState,
): SessionDisplayProjectionRecord {
  return {
    sessionId,
    preview: display.preview,
    previewSeen: display.previewSeen ? 1 : 0,
    title: display.title,
    titleSource: display.titleSource,
    updatedAt: display.updatedAt,
  };
}

function fromDisplayRecord(
  record: SessionDisplayProjectionRecord | undefined,
): SessionDisplayState {
  if (record === undefined) return emptyDisplayState();
  return {
    preview: record.preview,
    previewSeen: record.previewSeen !== 0,
    title: record.title,
    titleSource: record.titleSource,
    updatedAt: record.updatedAt,
  };
}

/**
 * Appends entries to the canonical per-session JSONL content store and updates
 * its SQLite control state/projections inside the caller's transaction.
 */
export function appendSessionContentTx(
  tx: Tx,
  sessionDir: string,
  sessionId: string,
  entries: AppendContentEntry[],
): number[] {
  if (entries.length === 0) return [];
  const dao = new SessionContentStateDAO(null);
  const state = dao.ensure(tx, sessionId);
  const inputs: ContentEntryInput[] = entries.map((entry) => ({
    id: entry.id,
    type: entry.type,
    parentId: entry.parentId,
    timestamp: entry.timestamp,
    data: entry.data,
  }));
  const startSeq = state.seq + 1;
  const appended = appendSessionContentFile(
    sessionDir,
    sessionId,
    startSeq,
    state.byteSize,
    inputs,
  );

  let leafId = state.leafId;
  let messageCount = state.messageCount;
  let latestTimestamp = state.latestTimestamp;
  let display = fromDisplayRecord(dao.display(tx, sessionId));
  for (const input of entries) {
    if (input.type !== entrySession) leafId = input.id;
    if (input.type === "message") messageCount++;
    if (input.timestamp > latestTimestamp) latestTimestamp = input.timestamp;
    display = applyEntryToDisplay(display, input);
  }
  dao.update(tx, {
    sessionId,
    seq: appended.seq,
    byteSize: appended.byteSize,
    leafId,
    messageCount,
    latestTimestamp,
  });
  dao.upsertDisplay(tx, toDisplayRecord(sessionId, display));
  const projections: SessionEventProjectionRecord[] = entries.map(
    (entry, index) => {
      const ids = projectionRunAndTurn(entry);
      return {
        id: entry.id,
        sessionId,
        seq: startSeq + index,
        type: entry.type,
        parentId: entry.parentId,
        runId: ids.runId,
        turnId: ids.turnId,
        timestamp: entry.timestamp,
      };
    },
  );
  dao.insertProjectionBatch(tx, projections);
  dao.setSessionContentStore(tx, "sessions", sessionId, "event_store");
  return entries.map((_, index) => startSeq + index);
}

/** Serializes one session entry object and appends it inside the transaction. */
export function appendSessionEntryTx(
  tx: Tx,
  sessionId: string,
  entry: unknown,
  parentId: string,
): number {
  const meta = getEntryMetadata(entry);
  if (meta.id === "" || meta.type === "") {
    throw new Error("content entry identity is required");
  }
  const sessionDir = sessionDirFromDB(tx);
  const seqs = appendSessionContentTx(tx, sessionDir, sessionId, [
    {
      id: meta.id,
      type: meta.type,
      parentId: parentId === "" ? null : parentId,
      timestamp: meta.timestamp.toISOString(),
      data: JSON.stringify(entry),
    },
  ]);
  return seqs[0] ?? 0;
}

/**
 * Reads the committed content entries for a session. Returns null when the
 * session has no content-state row (legacy SQLite transcript compatibility).
 */
export function readCommittedSessionContent(
  db: DB,
  sessionDir: string,
  sessionId: string,
): ContentEntryRecord[] | null {
  const state = new SessionContentStateDAO(null).state(db, sessionId);
  if (state === undefined) return null;
  return readSessionContentFile(sessionDir, sessionId, state.byteSize);
}

/** Returns the current branch leaf from the content control state, falling
 * back to the legacy entries table only for un-migrated test fixtures. */
export function currentSessionLeafTx(tx: Tx, sessionId: string): string {
  const state = new SessionContentStateDAO(null).state(tx, sessionId);
  if (state !== undefined) return state.leafId;
  return new SessionDAO(null).currentLeaf(
    tx,
    "entries",
    sessionId,
    entrySession,
  );
}

/** Finds one committed content entry by its stable entry ID. */
export function findCommittedContentEntry(
  db: DB,
  sessionDir: string,
  sessionId: string,
  entryId: string,
): ContentEntryRecord | undefined {
  const entries = readCommittedSessionContent(db, sessionDir, sessionId);
  if (entries === null) return undefined;
  return entries.find((entry) => entry.id === entryId);
}

/** Reads the display projection for a session (or an empty default). */
export function readSessionDisplayState(
  db: DB,
  sessionId: string,
): SessionDisplayState {
  return fromDisplayRecord(
    new SessionContentStateDAO(null).display(db, sessionId),
  );
}

/** True when the session uses the per-session JSONL content store. */
export function sessionUsesJsonlContent(db: DB, sessionId: string): boolean {
  return new SessionContentStateDAO(null).state(db, sessionId) !== undefined;
}
