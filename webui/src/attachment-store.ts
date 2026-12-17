// The React-free attachment/artifact store (W4 follow-up).
//
// A work-directory path becomes a deliverable only through the Runtime-owned
// `publish_artifact` (or an authorized attachment resolver), and an uploaded
// file becomes provider content only through the Runtime's attachment storage.
// This store is the browser half of that contract: it lists, uploads, and reads
// back through the Core's `attachment.*` methods, so the browser never learns a
// storage path, never writes one, and never infers an artifact from text
// (AGENTS.md "One attachment/artifact lifecycle").
//
// One lifecycle, three states the Runtime owns: an uploaded file is `accepted`, a
// published artifact is `generated`, and a stale row is `expired`. The Core's
// list filter spells the first one `input` (it maps it onto the stored status),
// so the row a front end reads back carries the Runtime's own vocabulary; this
// module translates it for display rather than re-spelling the protocol.

import type { CoreAttachment } from "./core-client.ts";

/** One attachment row as the panel renders it. */
export interface AttachmentRow {
  attachmentId: string;
  filename: string;
  kind: string;
  mediaType: string;
  size: number;
  status: string;
  runId: string;
  createdAt: string;
}

/** Everything the attachment panel renders. */
export interface AttachmentState {
  /** The session whose attachments are listed. */
  sessionId: string;
  rows: AttachmentRow[];
  /** True while a Core call is in flight. */
  loading: boolean;
  /** True while an upload is in flight. */
  uploading: boolean;
  /** Last error, surfaced in the panel. */
  error: string;
  /** True once the Core has refused a call for want of credentials. */
  needsPassword: boolean;
  /** Notice about the last completed upload. */
  notice: string;
}

/** The store's transport surface (a `CoreClient` satisfies it). */
export interface AttachmentTransport {
  listAttachments(
    sessionId: string,
    status?: string,
  ): Promise<CoreAttachment[]>;
  storeAttachment(input: {
    sessionId: string;
    runId: string;
    filename: string;
    kind: string;
    mediaType: string;
    contentBase64: string;
  }): Promise<CoreAttachment>;
  fetchAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<{ filename: string; mediaType: string; contentBase64: string }>;
}

/** Options for {@link AttachmentStore}. */
export interface AttachmentStoreOptions {
  transport: AttachmentTransport;
  /** The run an upload is attributed to; blank for one made outside a run. */
  runId?: string;
}

/**
 * The label one lifecycle status is shown as. The Runtime's vocabulary is not
 * the user's, and a front end may not invent a second set of states.
 */
export function attachmentStatusLabel(status: string): string {
  switch (status) {
    case "accepted":
      return "input";
    case "generated":
      return "artifact";
    case "expired":
      return "expired";
    default:
      return status;
  }
}

/** The upload kinds the Core accepts, mapped from a file's media type. */
export type AttachmentKind = "file" | "image" | "audio" | "video";

/** Owns the attachment rows of one session. */
export class AttachmentStore {
  readonly #transport: AttachmentTransport;
  readonly #runId: string;
  readonly #listeners = new Set<() => void>();
  #state: AttachmentState;
  #snapshot: AttachmentState;
  #openSeq = 0;

  constructor(options: AttachmentStoreOptions) {
    this.#transport = options.transport;
    this.#runId = options.runId ?? "";
    this.#state = {
      sessionId: "",
      rows: [],
      loading: false,
      uploading: false,
      error: "",
      needsPassword: false,
      notice: "",
    };
    this.#snapshot = this.#state;
  }

  /** The current immutable snapshot. */
  getState(): AttachmentState {
    return this.#snapshot;
  }

  /** Subscribes to changes; returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Points the store at one session and reads its attachments.
   *
   * A blank session clears the list: a new session has no attachments yet, and
   * showing the previous one's files over it would be a lie.
   */
  async open(sessionId: string): Promise<void> {
    const seq = ++this.#openSeq;
    if (sessionId === "") {
      this.#commit({
        sessionId: "",
        rows: [],
        loading: false,
        error: "",
        needsPassword: false,
        notice: "",
      });
      return;
    }
    this.#commit({ sessionId, loading: true, error: "", notice: "" });
    try {
      const rows = await this.#transport.listAttachments(sessionId);
      if (seq !== this.#openSeq || sessionId !== this.#state.sessionId) return;
      this.#commit({
        rows: rows.map(toRow),
        loading: false,
        needsPassword: false,
      });
    } catch (error) {
      if (seq !== this.#openSeq || sessionId !== this.#state.sessionId) return;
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

  /** Uploads one file into the Runtime's storage and lists the session again. */
  async upload(file: {
    name: string;
    type: string;
    size: number;
    /** Reads the file as an ArrayBuffer. */
    arrayBuffer(): Promise<ArrayBuffer>;
  }): Promise<void> {
    const { sessionId } = this.#state;
    if (sessionId === "") {
      this.#commit({ error: "open a session before attaching a file" });
      return;
    }
    this.#commit({ uploading: true, error: "", notice: "" });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const stored = await this.#transport.storeAttachment({
        sessionId,
        runId: this.#runId,
        filename: file.name,
        kind: attachmentKindFor(file.type),
        mediaType: file.type,
        contentBase64: base64FromBytes(bytes),
      });
      const rows = await this.#transport.listAttachments(sessionId);
      if (sessionId !== this.#state.sessionId) return;
      this.#commit({
        rows: rows.map(toRow),
        uploading: false,
        needsPassword: false,
        notice: `attached ${stored.filename}`,
      });
    } catch (error) {
      if (sessionId !== this.#state.sessionId) return;
      if (isAuthError(error)) {
        this.#commit({ uploading: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        uploading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Reads one attachment back as a downloadable blob URL. */
  async download(attachmentId: string): Promise<string> {
    const { sessionId } = this.#state;
    if (sessionId === "") throw new Error("open a session first");
    const opened = await this.#transport.fetchAttachment(
      sessionId,
      attachmentId,
    );
    return blobUrlFor(opened.filename, opened.mediaType, opened.contentBase64);
  }

  /** Drops the last error or notice. */
  clearMessages(): void {
    this.#commit({ error: "", notice: "" });
  }

  /** Surfaces one failure that happened outside the store's own calls. */
  reportError(error: unknown): void {
    this.#commit({
      error: error instanceof Error ? error.message : String(error),
    });
  }

  #commit(patch: Partial<AttachmentState>): void {
    this.#state = { ...this.#state, ...patch };
    this.#snapshot = this.#state;
    for (const listener of [...this.#listeners]) listener();
  }
}

/** Maps one projected attachment onto the row the panel renders. */
export function toRow(attachment: CoreAttachment): AttachmentRow {
  return {
    attachmentId: attachment.attachmentId,
    filename: attachment.filename,
    kind: attachment.kind,
    mediaType: attachment.mediaType,
    size: attachment.size,
    status: attachment.status,
    runId: attachment.runId,
    createdAt: attachment.createdAt,
  };
}

/** The attachment kind one media type belongs to. */
export function attachmentKindFor(mediaType: string): AttachmentKind {
  const type = mediaType.trim().toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  return "file";
}

/** Base64-encodes bytes, in chunks so a large file does not blow the stack. */
export function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

/** Builds one object URL for a base64 payload, for a download link. */
export function blobUrlFor(
  filename: string,
  mediaType: string,
  contentBase64: string,
): string {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {
    type: mediaType === "" ? "application/octet-stream" : mediaType,
  });
  const url = URL.createObjectURL(blob);
  // The name is only a hint for the browser's download; the Runtime owns the
  // stored copy and its identity.
  void filename;
  return url;
}

/** Reports whether an error is the Core refusing for want of credentials. */
function isAuthError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "CoreClientAuthError" || /HTTP 40[13]/.test(error.message))
  );
}

/** Formats one byte count for the panel. */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
