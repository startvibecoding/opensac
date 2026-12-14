import type { DB } from "../db/mod.ts";
import { execChanges, inList, queryAll, queryOptional } from "./database.ts";

/**
 * The durable content-plane control state for one session. SQLite stores only
 * this small boundary record (committed sequence, byte length, leaf id, and
 * counters); transcript payload lives in the per-session JSONL store.
 */
export interface SessionContentStateRecord {
  sessionId: string;
  seq: number;
  byteSize: number;
  leafId: string;
  messageCount: number;
  latestTimestamp: string;
}

/** Rebuildable list/title fields derived from the content store. */
export interface SessionDisplayProjectionRecord {
  sessionId: string;
  preview: string;
  previewSeen: number;
  title: string;
  titleSource: string;
  updatedAt: string;
}

/** Rebuildable metadata index row for one committed content event. */
export interface SessionEventProjectionRecord {
  id: string;
  sessionId: string;
  seq: number;
  type: string;
  parentId: string | null;
  runId: string;
  turnId: string;
  timestamp: string;
}

const stateColumns = `session_id AS sessionId, seq, byte_size AS byteSize,
  leaf_id AS leafId, message_count AS messageCount,
  latest_timestamp AS latestTimestamp`;

const displayColumns = `session_id AS sessionId, preview,
  preview_seen AS previewSeen, title, title_source AS titleSource,
  updated_at AS updatedAt`;

export class SessionContentStateDAO {
  private readonly db: DB | null;

  constructor(db: DB | null) {
    this.db = db;
  }

  state(
    executor: DB,
    sessionId: string,
  ): SessionContentStateRecord | undefined {
    const row = queryOptional<SessionContentStateRecord>(
      executor,
      `SELECT ${stateColumns} FROM session_content_state
       WHERE session_id = ? LIMIT 1`,
      [sessionId],
    );
    return row === undefined ? undefined : normalizeState(row);
  }

  states(executor: DB, sessionIds: string[]): SessionContentStateRecord[] {
    if (sessionIds.length === 0) return [];
    const { sql, params } = inList(sessionIds);
    return queryAll<SessionContentStateRecord>(
      executor,
      `SELECT ${stateColumns} FROM session_content_state
       WHERE session_id IN (${sql})`,
      params,
    ).map(normalizeState);
  }

  ensure(executor: DB, sessionId: string): SessionContentStateRecord {
    execChanges(
      executor,
      `INSERT OR IGNORE INTO session_content_state
        (session_id, seq, byte_size, leaf_id, message_count, latest_timestamp)
       VALUES (?, 0, 0, '', 0, '')`,
      [sessionId],
    );
    const record = this.state(executor, sessionId);
    if (record === undefined) {
      throw new Error(`session content state not found: ${sessionId}`);
    }
    return record;
  }

  update(executor: DB, record: SessionContentStateRecord): void {
    execChanges(
      executor,
      `UPDATE session_content_state
       SET seq = ?, byte_size = ?, leaf_id = ?, message_count = ?,
           latest_timestamp = ?
       WHERE session_id = ?`,
      [
        record.seq,
        record.byteSize,
        record.leafId,
        record.messageCount,
        record.latestTimestamp,
        record.sessionId,
      ],
    );
  }

  /** Updates the persisted canonical content-store mode on the session row. */
  setSessionContentStore(
    executor: DB,
    table: string,
    sessionId: string,
    store: string,
  ): void {
    execChanges(
      executor,
      `UPDATE ${table} SET content_store = ? WHERE id = ?`,
      [store, sessionId],
    );
  }

  display(
    executor: DB,
    sessionId: string,
  ): SessionDisplayProjectionRecord | undefined {
    const row = queryOptional<SessionDisplayProjectionRecord>(
      executor,
      `SELECT ${displayColumns} FROM session_display_projection
       WHERE session_id = ? LIMIT 1`,
      [sessionId],
    );
    return row === undefined ? undefined : normalizeDisplay(row);
  }

  displays(
    executor: DB,
    sessionIds: string[],
  ): SessionDisplayProjectionRecord[] {
    if (sessionIds.length === 0) return [];
    const { sql, params } = inList(sessionIds);
    return queryAll<SessionDisplayProjectionRecord>(
      executor,
      `SELECT ${displayColumns} FROM session_display_projection
       WHERE session_id IN (${sql})`,
      params,
    ).map(normalizeDisplay);
  }

  upsertDisplay(executor: DB, record: SessionDisplayProjectionRecord): void {
    execChanges(
      executor,
      `INSERT INTO session_display_projection
        (session_id, preview, preview_seen, title, title_source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         preview = excluded.preview,
         preview_seen = excluded.preview_seen,
         title = excluded.title,
         title_source = excluded.title_source,
         updated_at = excluded.updated_at`,
      [
        record.sessionId,
        record.preview,
        record.previewSeen,
        record.title,
        record.titleSource,
        record.updatedAt,
      ],
    );
  }

  insertProjectionBatch(
    executor: DB,
    records: SessionEventProjectionRecord[],
  ): void {
    for (const record of records) {
      execChanges(
        executor,
        `INSERT INTO session_event_projections
          (id, session_id, seq, type, parent_id, run_id, turn_id, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.sessionId,
          record.seq,
          record.type,
          record.parentId,
          record.runId,
          record.turnId,
          record.timestamp,
        ],
      );
    }
  }

  projections(executor: DB, sessionId: string): SessionEventProjectionRecord[] {
    return queryAll<SessionEventProjectionRecord>(
      executor,
      `SELECT id, session_id AS sessionId, seq, type,
              parent_id AS parentId, run_id AS runId, turn_id AS turnId,
              timestamp
       FROM session_event_projections
       WHERE session_id = ? ORDER BY seq ASC`,
      [sessionId],
    );
  }

  maxSeq(executor: DB, sessionId: string): number {
    return (
      queryOptional<{ seq: number }>(
        executor,
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM session_event_projections
         WHERE session_id = ?`,
        [sessionId],
      )?.seq ?? 0
    );
  }

  /** Latest projected display titles of child sessions of a parent session. */
  childTitles(executor: DB, parentSessionId: string): string[] {
    return queryAll<{ title: string }>(
      executor,
      `SELECT d.title AS title
       FROM session_display_projection AS d
       JOIN sessions AS s ON s.id = d.session_id
       WHERE s.parent_session = ? AND d.title <> ''`,
      [parentSessionId],
    ).map((row) => String(row.title ?? ""));
  }

  deleteProjections(executor: DB, sessionId: string): void {
    execChanges(
      executor,
      `DELETE FROM session_event_projections WHERE session_id = ?`,
      [sessionId],
    );
  }
}

function normalizeState(
  record: SessionContentStateRecord,
): SessionContentStateRecord {
  return {
    sessionId: String(record.sessionId ?? ""),
    seq: Number(record.seq ?? 0),
    byteSize: Number(record.byteSize ?? 0),
    leafId: String(record.leafId ?? ""),
    messageCount: Number(record.messageCount ?? 0),
    latestTimestamp: String(record.latestTimestamp ?? ""),
  };
}

function normalizeDisplay(
  record: SessionDisplayProjectionRecord,
): SessionDisplayProjectionRecord {
  return {
    sessionId: String(record.sessionId ?? ""),
    preview: String(record.preview ?? ""),
    previewSeen: Number(record.previewSeen ?? 0),
    title: String(record.title ?? ""),
    titleSource: String(record.titleSource ?? ""),
    updatedAt: String(record.updatedAt ?? ""),
  };
}
