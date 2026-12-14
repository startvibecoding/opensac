// Per-session JSONL content store.
//
// SQLite remains the session/control-plane database (catalog, runs, leases,
// turns, deliveries, projections). The canonical transcript payload lives in
// one append-only JSONL log per session:
//
//   <session-dir>/event-store/<session-id>/events.jsonl
//
// Every line is one session entry envelope. The durable SQLite control state
// records the committed byte length and sequence; bytes beyond that boundary
// are an uncommitted tail from a failed transaction and are ignored by readers
// and truncated by the next writer.
//
// The file is private to src/session. Adapters and front ends must go through
// the Runtime/session APIs and never open it directly.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import type { FsFile } from "../platform/runtime.ts";
import * as path from "../compat/path.ts";
import { truncateWithSuffix } from "../util/truncate.ts";

export const sessionContentDirectoryName = "event-store";
export const sessionContentFileName = "events.jsonl";

/** One persisted content entry, matching the legacy `entries` row shape. */
export interface ContentEntryRecord {
  seq: number;
  sessionId: string;
  id: string;
  type: string;
  parentId: string | null;
  timestamp: string;
  /** JSON-serialized session entry payload. */
  data: string;
}

/** Input for one content append; seq/sessionId are assigned by the store. */
export interface ContentEntryInput {
  id: string;
  type: string;
  parentId: string | null;
  timestamp: string;
  /** JSON-serialized session entry payload. */
  data: string;
}

/** The rebuildable list/title projection derived from a transcript. */
export interface SessionDisplayState {
  preview: string;
  previewSeen: boolean;
  title: string;
  titleSource: string;
  updatedAt: string;
}

/** Complete derived state for one session content log. */
export interface SessionContentSummary {
  seq: number;
  byteSize: number;
  leafId: string;
  messageCount: number;
  latestTimestamp: string;
  display: SessionDisplayState;
}

interface ContentLine {
  schema: number;
  seq: number;
  eventId: string;
  sessionId: string;
  kind: string;
  parentId: string | null;
  createdAt: string;
  payload: unknown;
}

interface ReadCacheEntry {
  fileSize: number;
  mtimeMs: number;
  byteSize: number;
  records: ContentEntryRecord[];
}

const readCache = new Map<string, ReadCacheEntry>();

/** Validates a session ID before using it as a private path component. */
export function validateContentSessionID(sessionId: string): void {
  if (
    sessionId === "" ||
    sessionId.trim() !== sessionId ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("\0")
  ) {
    throw new Error(
      `session content store ID must be a single non-empty path component: ${JSON.stringify(
        sessionId,
      )}`,
    );
  }
}

/** Directory owning one session's JSONL content. */
export function sessionContentDir(
  sessionDir: string,
  sessionId: string,
): string {
  validateContentSessionID(sessionId);
  return path.join(sessionDir, sessionContentDirectoryName, sessionId);
}

/** Path of one session's JSONL content file. */
export function sessionContentPath(
  sessionDir: string,
  sessionId: string,
): string {
  return path.join(
    sessionContentDir(sessionDir, sessionId),
    sessionContentFileName,
  );
}

export function emptyDisplayState(): SessionDisplayState {
  return {
    preview: "",
    previewSeen: false,
    title: "",
    titleSource: "",
    updatedAt: "",
  };
}

function messagePreview(data: string): string {
  let parsed: {
    message?: {
      role?: string;
      content?: string;
      contents?: { type?: string; text?: string }[];
    };
  };
  try {
    parsed = JSON.parse(data) as typeof parsed;
  } catch {
    return "";
  }
  const message = parsed.message;
  if (message === undefined || message?.role !== "user") return "";
  let text = message.content ?? "";
  if (text === "") {
    for (const block of message.contents ?? []) {
      if (
        block.type === "text" &&
        block.text !== undefined &&
        block.text !== ""
      ) {
        text = block.text;
        break;
      }
    }
  }
  if (text === "") return "";
  return truncateWithSuffix(text, 60, "...");
}

function sessionInfoFromData(data: string): { name: string; source: string } {
  try {
    const parsed = JSON.parse(data) as { name?: unknown; source?: unknown };
    return {
      name: typeof parsed.name === "string" ? parsed.name : "",
      source: typeof parsed.source === "string" ? parsed.source : "",
    };
  } catch {
    return { name: "", source: "" };
  }
}

/** Folds one content entry into the rebuildable display projection. */
export function applyEntryToDisplay(
  current: SessionDisplayState,
  entry: ContentEntryInput,
): SessionDisplayState {
  const next: SessionDisplayState = { ...current };
  if (entry.timestamp > next.updatedAt) next.updatedAt = entry.timestamp;
  if (entry.type === "message" && !next.previewSeen) {
    next.previewSeen = true;
    next.preview = messagePreview(entry.data);
  }
  if (entry.type === "session_info") {
    const info = sessionInfoFromData(entry.data);
    if (info.name !== "") {
      next.title = info.name;
      next.titleSource = info.source;
    }
  }
  return next;
}

/** Derives the complete state for a sequence of committed entries. */
export function summarizeSessionContent(
  sessionId: string,
  entries: ContentEntryInput[],
  byteSize: number,
): SessionContentSummary {
  let seq = 0;
  let leafId = "";
  let messageCount = 0;
  let latestTimestamp = "";
  let display = emptyDisplayState();
  for (const entry of entries) {
    seq++;
    if (entry.type !== "session") leafId = entry.id;
    if (entry.type === "message") messageCount++;
    if (entry.timestamp > latestTimestamp) latestTimestamp = entry.timestamp;
    display = applyEntryToDisplay(display, entry);
  }
  void sessionId;
  return {
    seq,
    byteSize,
    leafId,
    messageCount,
    latestTimestamp,
    display,
  };
}

function encodeLine(
  sessionId: string,
  seq: number,
  entry: ContentEntryInput,
): string {
  let payload: unknown;
  try {
    payload = JSON.parse(entry.data) as unknown;
  } catch (err) {
    throw new Error(
      `content entry ${entry.id} payload is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const line: ContentLine = {
    schema: 1,
    seq,
    eventId: entry.id,
    sessionId,
    kind: entry.type,
    parentId: entry.parentId,
    createdAt: entry.timestamp,
    payload,
  };
  return JSON.stringify(line) + "\n";
}

function encodeEntries(
  sessionId: string,
  startSeq: number,
  entries: ContentEntryInput[],
): { bytes: Uint8Array; seq: number } {
  let text = "";
  for (let i = 0; i < entries.length; i++) {
    text += encodeLine(sessionId, startSeq + i, entries[i]);
  }
  return {
    bytes: new TextEncoder().encode(text),
    seq: startSeq + entries.length - 1,
  };
}

function decodeRecords(
  sessionId: string,
  text: string,
  byteSize: number,
): ContentEntryRecord[] {
  if (byteSize === 0) return [];
  if (text === "") return [];
  if (!text.endsWith("\n")) {
    throw new Error(
      `session content store for ${sessionId} ends with an incomplete record`,
    );
  }
  const lines = text.slice(0, -1).split("\n");
  const records: ContentEntryRecord[] = [];
  let expected = 1;
  const seen = new Set<string>();
  for (const raw of lines) {
    let parsed: ContentLine;
    try {
      parsed = JSON.parse(raw) as ContentLine;
    } catch (err) {
      throw new Error(
        `session content store for ${sessionId} has corrupt JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof parsed.seq !== "number" ||
      typeof parsed.eventId !== "string" ||
      parsed.eventId === "" ||
      typeof parsed.kind !== "string" ||
      parsed.kind === "" ||
      typeof parsed.createdAt !== "string" ||
      parsed.payload === undefined
    ) {
      throw new Error(
        `session content store for ${sessionId} has an invalid record`,
      );
    }
    if (parsed.sessionId !== sessionId) {
      throw new Error(
        `session content store for ${sessionId} contains record for ${JSON.stringify(
          parsed.sessionId,
        )}`,
      );
    }
    if (parsed.seq !== expected) {
      throw new Error(
        `session content store for ${sessionId} has non-contiguous sequence ${parsed.seq}, want ${expected}`,
      );
    }
    if (seen.has(parsed.eventId)) {
      throw new Error(
        `session content store for ${sessionId} has duplicate event ${parsed.eventId}`,
      );
    }
    seen.add(parsed.eventId);
    expected++;
    records.push({
      seq: parsed.seq,
      sessionId,
      id: parsed.eventId,
      type: parsed.kind,
      parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
      timestamp: parsed.createdAt,
      data: JSON.stringify(parsed.payload),
    });
  }
  return records;
}

function fileStat(pathValue: string): { size: number; mtimeMs: number } | null {
  try {
    const info = nodeRuntime.statSync(pathValue);
    return { size: info.size, mtimeMs: info.mtime?.getTime() ?? 0 };
  } catch (err) {
    if (err instanceof nodeRuntime.errors.NotFound) return null;
    throw new Error(`inspect session content store ${pathValue}: ${err}`);
  }
}

/**
 * Reads committed content entries in sequence order. When `byteSize` is
 * provided, only the committed prefix is decoded; a longer physical file is an
 * uncommitted tail from a rolled-back transaction.
 */
export function readSessionContentFile(
  sessionDir: string,
  sessionId: string,
  byteSize?: number,
): ContentEntryRecord[] {
  const filePath = sessionContentPath(sessionDir, sessionId);
  const stat = fileStat(filePath);
  if (stat === null) {
    if (byteSize !== undefined && byteSize > 0) {
      throw new Error(
        `session content store for ${sessionId} is missing (${filePath})`,
      );
    }
    return [];
  }
  const limit = byteSize === undefined ? stat.size : byteSize;
  if (limit > stat.size) {
    throw new Error(
      `session content store for ${sessionId} is truncated: want ${limit} bytes, have ${stat.size}`,
    );
  }
  const cached = readCache.get(filePath);
  if (
    cached !== undefined &&
    cached.fileSize === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.byteSize === limit
  ) {
    return [...cached.records];
  }
  const bytes = nodeRuntime.readFileSync(filePath);
  const text = new TextDecoder().decode(bytes.subarray(0, limit));
  const records = decodeRecords(sessionId, text, limit);
  readCache.set(filePath, {
    fileSize: stat.size,
    mtimeMs: stat.mtimeMs,
    byteSize: limit,
    records,
  });
  return [...records];
}

function openForUpdate(filePath: string): FsFile {
  const stat = fileStat(filePath);
  if (stat === null) {
    return nodeRuntime.openSync(filePath, {
      write: true,
      create: true,
      truncate: true,
      mode: 0o600,
    });
  }
  return nodeRuntime.openSync(filePath, {
    read: true,
    write: true,
    truncate: false,
  });
}

function writeAll(file: FsFile, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = file.writeSync(bytes.subarray(offset));
    if (written <= 0) throw new Error("short write to session content store");
    offset += written;
  }
}

/**
 * Appends one or more entries at the committed byte boundary. Any bytes past
 * that boundary (an uncommitted tail) are truncated first, so a retry after a
 * rolled-back SQLite transaction overwrites its orphan records cleanly.
 */
export function appendSessionContentFile(
  sessionDir: string,
  sessionId: string,
  startSeq: number,
  byteSize: number,
  entries: ContentEntryInput[],
): { byteSize: number; seq: number } {
  if (entries.length === 0) return { byteSize, seq: startSeq - 1 };
  const filePath = sessionContentPath(sessionDir, sessionId);
  nodeRuntime.mkdirSync(path.dirname(filePath), {
    recursive: true,
    mode: 0o700,
  });
  const stat = fileStat(filePath);
  if (stat === null && byteSize > 0) {
    throw new Error(
      `session content store for ${sessionId} is missing (${filePath})`,
    );
  }
  const { bytes, seq } = encodeEntries(sessionId, startSeq, entries);
  const file = openForUpdate(filePath);
  try {
    const currentSize = stat?.size ?? 0;
    if (currentSize < byteSize) {
      throw new Error(
        `session content store for ${sessionId} is truncated: want ${byteSize} bytes, have ${currentSize}`,
      );
    }
    if (currentSize > byteSize) file.truncateSync(byteSize);
    file.seekSync(byteSize);
    writeAll(file, bytes);
    file.syncSync();
  } finally {
    file.close();
  }
  readCache.delete(filePath);
  return { byteSize: byteSize + bytes.length, seq };
}

/** Replaces the whole file, used by migration/rebuild paths. */
export function replaceSessionContentFile(
  sessionDir: string,
  sessionId: string,
  entries: ContentEntryInput[],
): { byteSize: number; seq: number; records: ContentEntryRecord[] } {
  const filePath = sessionContentPath(sessionDir, sessionId);
  if (entries.length === 0) {
    removeSessionContent(sessionDir, sessionId);
    return { byteSize: 0, seq: 0, records: [] };
  }
  nodeRuntime.mkdirSync(path.dirname(filePath), {
    recursive: true,
    mode: 0o700,
  });
  const { bytes, seq } = encodeEntries(sessionId, 1, entries);
  const file = nodeRuntime.openSync(filePath, {
    write: true,
    create: true,
    truncate: true,
    mode: 0o600,
  });
  try {
    writeAll(file, bytes);
    file.syncSync();
  } finally {
    file.close();
  }
  readCache.delete(filePath);
  const records: ContentEntryRecord[] = entries.map((entry, index) => ({
    seq: index + 1,
    sessionId,
    id: entry.id,
    type: entry.type,
    parentId: entry.parentId,
    timestamp: entry.timestamp,
    data: entry.data,
  }));
  return { byteSize: bytes.length, seq, records };
}

/** Removes one session's content directory. */
export function removeSessionContent(
  sessionDir: string,
  sessionId: string,
): void {
  const dir = sessionContentDir(sessionDir, sessionId);
  try {
    nodeRuntime.removeSync(dir, { recursive: true });
  } catch (err) {
    if (!(err instanceof nodeRuntime.errors.NotFound)) throw err;
  }
  readCache.delete(path.join(dir, sessionContentFileName));
}

/** Reports whether a session has a physical JSONL content file. */
export function sessionContentExists(
  sessionDir: string,
  sessionId: string,
): boolean {
  return fileStat(sessionContentPath(sessionDir, sessionId)) !== null;
}
