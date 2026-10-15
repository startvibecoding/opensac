// The attachment panel (W4 follow-up): the files attached to one conversation.
//
// The panel is a projection, not a store of its own: every row comes from the
// Core's `attachment.list`, an upload goes through `attachment.store` into the
// Runtime's own storage, and a download goes through `attachment.fetch`. The
// browser never sees a storage path, never writes one, and never infers an
// artifact from assistant text — a work-directory path becomes a deliverable only
// through the Runtime-owned `publish_artifact` (AGENTS.md "One
// attachment/artifact lifecycle").
//
// One lifecycle, three states the Runtime owns: an uploaded file is `accepted`, a
// published artifact is `generated`, and a stale row is `expired`. Uploaded files
// and artifacts share one list because to a user they are the same thing: what
// this conversation is carrying.

import { useEffect, useRef, useSyncExternalStore } from "react";

import { Button } from "../vendored/primitives/Button.tsx";
import { StateDot } from "../vendored/primitives/StateDot.tsx";
import { Tag } from "../vendored/primitives/Tag.tsx";
import {
  attachmentStatusLabel,
  formatBytes,
  type AttachmentStore,
} from "./attachment-store.ts";

/** Props for the attachment panel. */
export interface AttachmentPanelProps {
  store: AttachmentStore;
  /** Called when the user leaves the panel. */
  onBack: () => void;
}

/** Renders one session's attachments and the upload control. */
export function AttachmentPanel({
  store,
  onBack,
}: AttachmentPanelProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const fileInput = useRef<HTMLInputElement>(null);

  // Opening the panel reads the list; the session id is what makes it one
  // session's files rather than every file the Core has ever stored. The id is
  // the only dependency that matters: re-reading on every render would loop.
  const sessionId = state.sessionId;
  useEffect(() => {
    void store.open(sessionId);
  }, [store, sessionId]);

  return (
    <main className="attachments">
      <header className="attachments-header">
        <h1>Attachments</h1>
        <Button variant="outline" type="button" onClick={onBack}>
          Back to conversation
        </Button>
      </header>

      {state.error !== "" && (
        <p className="attachments-error" role="alert">
          {state.error}
        </p>
      )}
      {state.notice !== "" && (
        <p className="attachments-notice">{state.notice}</p>
      )}

      <section className="attachments-upload">
        <input
          ref={fileInput}
          type="file"
          aria-label="Attach a file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file === undefined) return;
            void store.upload(file);
            // Reset the control so choosing the same file twice still uploads.
            event.target.value = "";
          }}
        />
        <Button
          variant="primary"
          type="button"
          disabled={state.uploading || state.sessionId === ""}
          onClick={() => fileInput.current?.click()}
        >
          {state.uploading ? "Uploading…" : "Attach a file"}
        </Button>
      </section>

      {state.loading ? (
        <p className="attachments-empty">Loading attachments…</p>
      ) : state.rows.length === 0 ? (
        <p className="attachments-empty">No files attached to this session.</p>
      ) : (
        <ul className="attachments-list">
          {state.rows.map((row) => (
            <li key={row.attachmentId} className="attachments-row">
              <StateDot state={row.status === "generated" ? "done" : "idle"} />
              <span className="attachments-name">{row.filename}</span>
              <Tag tone="quiet">{row.kind}</Tag>
              <Tag tone={row.status === "generated" ? "success" : "quiet"}>
                {attachmentStatusLabel(row.status)}
              </Tag>
              <span className="attachments-size">{formatBytes(row.size)}</span>
              <Button
                variant="outline"
                type="button"
                onClick={() => {
                  void store
                    .download(row.attachmentId)
                    .then((url) => {
                      const link = document.createElement("a");
                      link.href = url;
                      link.download = row.filename;
                      link.click();
                      URL.revokeObjectURL(url);
                    })
                    .catch(() => {
                      // A failed download is a panel error, not a crash: the
                      // Core refused or the row is gone.
                      store.clearMessages();
                    });
                }}
              >
                Download
              </Button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
