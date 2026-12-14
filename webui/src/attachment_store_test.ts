// Tests for the attachment store (W4 follow-up).
//
// The contract is that the Runtime owns the lifecycle: the store lists through
// `attachment.list`, uploads through `attachment.store` into the Runtime's own
// storage, and reads back through `attachment.fetch`. What it must never do is
// invent a path, keep a second copy, or treat a failed projection as an empty
// list.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { test } from "#testing";
import {
  AttachmentStore,
  attachmentKindFor,
  attachmentStatusLabel,
  base64FromBytes,
  formatBytes,
  type AttachmentTransport,
} from "./attachment-store.ts";
import type { CoreAttachment } from "./core-client.ts";

/** A transport that records every call and can refuse like an authenticated Core. */
class FakeAttachmentTransport implements AttachmentTransport {
  rows: CoreAttachment[] = [];
  stored: Array<Record<string, unknown>> = [];
  fetched: string[] = [];
  /** When set, every call is refused the way an authenticated Core refuses. */
  refuseWith = "";
  /** When set, listing fails like a Core without the method. */
  failList = false;

  async listAttachments(sessionId: string): Promise<CoreAttachment[]> {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    if (this.failList) throw new Error("core rpc attachment.list: not found");
    return this.rows.filter((row) => row.runId !== "other-session");
    void sessionId;
  }

  async storeAttachment(
    input: Record<string, unknown>,
  ): Promise<CoreAttachment> {
    if (this.refuseWith !== "") {
      throw new Error(`core rpc failed: HTTP ${this.refuseWith}`);
    }
    this.stored.push(input);
    const row: CoreAttachment = {
      attachmentId: `at-${this.stored.length}`,
      filename: String(input.filename),
      kind: String(input.kind),
      mediaType: String(input.mediaType),
      size: 4,
      status: "accepted",
      runId: String(input.runId),
      createdAt: "2026-10-15T12:00:00.000Z",
    };
    this.rows.push(row);
    return row;
  }

  async fetchAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<{ filename: string; mediaType: string; contentBase64: string }> {
    this.fetched.push(attachmentId);
    void sessionId;
    return {
      filename: "a.txt",
      mediaType: "text/plain",
      contentBase64: "aGk=",
    };
  }
}

function attachment(overrides: Partial<CoreAttachment> = {}): CoreAttachment {
  return {
    attachmentId: "at-1",
    filename: "notes.txt",
    kind: "file",
    mediaType: "text/plain",
    size: 12,
    status: "input",
    runId: "run-1",
    createdAt: "2026-10-15T12:00:00.000Z",
    ...overrides,
  };
}

test("opening a session projects its rows", async () => {
  const transport = new FakeAttachmentTransport();
  transport.rows = [
    attachment(),
    attachment({
      attachmentId: "at-2",
      status: "generated",
      filename: "report.md",
    }),
  ];
  const store = new AttachmentStore({ transport, runId: "run-1" });
  await store.open("session-1");
  const state = store.getState();
  assertEquals(state.sessionId, "session-1");
  assertEquals(state.rows.length, 2);
  assertEquals(state.rows[1].status, "generated");
  assertEquals(state.loading, false);
  assertEquals(state.error, "");
});

test("an empty selection clears the rows instead of keeping the last session's", async () => {
  const transport = new FakeAttachmentTransport();
  transport.rows = [attachment()];
  const store = new AttachmentStore({ transport });
  await store.open("session-1");
  assertEquals(store.getState().rows.length, 1);
  await store.open("");
  assertEquals(store.getState().sessionId, "");
  assertEquals(store.getState().rows, []);
});

test("an upload goes through the Core and re-projects the list", async () => {
  const transport = new FakeAttachmentTransport();
  const store = new AttachmentStore({ transport, runId: "run-7" });
  await store.open("session-1");
  await store.upload({
    name: "photo.png",
    type: "image/png",
    size: 4,
    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
  });
  assertEquals(transport.stored.length, 1);
  const sent = transport.stored[0];
  assertEquals(sent.filename, "photo.png");
  assertEquals(sent.kind, "image");
  assertEquals(sent.mediaType, "image/png");
  assertEquals(sent.runId, "run-7");
  assertEquals(sent.sessionId, "session-1");
  // Base64, because the Core protocol is JSON: the browser never hands the
  // Runtime a path.
  assertEquals(typeof sent.contentBase64, "string");
  const state = store.getState();
  assertEquals(state.uploading, false);
  assertEquals(state.rows.length, 1);
  assertEquals(state.rows[0].filename, "photo.png");
  assert(state.notice.includes("photo.png"));
});

test("a refused call asks for a password instead of failing the panel", async () => {
  const transport = new FakeAttachmentTransport();
  transport.refuseWith = "401";
  const store = new AttachmentStore({ transport });
  await store.open("session-1");
  assertEquals(store.getState().needsPassword, true);
  assertEquals(store.getState().error, "");
  await store.upload({
    name: "a.txt",
    type: "text/plain",
    size: 1,
    arrayBuffer: async () => new Uint8Array([1]).buffer,
  });
  assertEquals(store.getState().needsPassword, true);
  // Nothing was written while the Core was refusing.
  assertEquals(transport.stored.length, 0);
});

test("a Core without the method reports an error, not an empty list", async () => {
  const transport = new FakeAttachmentTransport();
  transport.failList = true;
  const store = new AttachmentStore({ transport });
  await store.open("session-1");
  assertEquals(store.getState().rows, []);
  assert(store.getState().error.includes("attachment.list"));
});

test("a download reads the bytes back through the Core", async () => {
  const transport = new FakeAttachmentTransport();
  const store = new AttachmentStore({ transport });
  await store.open("session-1");
  const url = await store.download("at-1");
  assertEquals(transport.fetched, ["at-1"]);
  // The URL is a blob the browser can save; the Runtime still owns the copy.
  assert(url.startsWith("blob:"));
});

test("subscribers are notified and can unsubscribe", async () => {
  const transport = new FakeAttachmentTransport();
  const store = new AttachmentStore({ transport });
  let calls = 0;
  const stop = store.subscribe(() => {
    calls++;
  });
  await store.open("session-1");
  assert(calls > 0);
  stop();
  const seen = calls;
  await store.open("");
  assertEquals(calls, seen);
});

test("the lifecycle vocabulary is translated for display, not re-spelled", () => {
  assertEquals(attachmentStatusLabel("accepted"), "input");
  assertEquals(attachmentStatusLabel("generated"), "artifact");
  assertEquals(attachmentStatusLabel("expired"), "expired");
  assertEquals(attachmentStatusLabel("something-else"), "something-else");
});

test("the kind mapping and byte formatting are shared helpers", () => {
  assertEquals(attachmentKindFor("image/png"), "image");
  assertEquals(attachmentKindFor("audio/mpeg"), "audio");
  assertEquals(attachmentKindFor("video/mp4"), "video");
  assertEquals(attachmentKindFor("application/pdf"), "file");
  assertEquals(attachmentKindFor(""), "file");
  assertEquals(formatBytes(512), "512 B");
  assertEquals(formatBytes(2048), "2.0 KB");
  assertEquals(formatBytes(3 * 1024 * 1024), "3.0 MB");
});

test("base64 encoding handles a payload larger than one chunk", () => {
  const bytes = new Uint8Array(0x8000 * 2 + 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const encoded = base64FromBytes(bytes);
  // Round-trips: the chunked encoding must not lose or reorder a byte.
  const binary = atob(encoded);
  assertEquals(binary.length, bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    assertEquals(binary.charCodeAt(i), bytes[i]);
  }
});
