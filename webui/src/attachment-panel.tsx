// The attachments overlay: the files and artifacts one conversation carries.
//
// The panel is a projection, not a store of its own: every row comes from the
// Core's `attachment.list`, an upload goes through `attachment.store` into the
// Runtime's own storage, and a download goes through `attachment.fetch`. The
// browser never sees a storage path and never infers an artifact from assistant
// text.
//
// The panel chrome is dsh's settings panel (mask + centered panel); each row is
// the vendored `FileCard` surface the composer uses for a pending file.

import { useEffect, useRef, useSyncExternalStore } from "react";

import { StateDot } from "../vendored/primitives/StateDot.tsx";
import { Tag } from "../vendored/primitives/Tag.tsx";
import { IconCloseOutlineRegular } from "../vendored/primitives/icons/index.tsx";
import fileCardCss from "../vendored/screens/attachment/FileCard.module.css";
import settingsCss from "../vendored/screens/settings/SettingsRoot.module.css";
import {
  attachmentStatusLabel,
  formatBytes,
  type AttachmentStore,
} from "./attachment-store.ts";

/** Props for the attachment panel. */
export interface AttachmentPanelProps {
  store: AttachmentStore;
  /** Called when the user leaves the panel. */
  onClose: () => void;
}

/** Renders one session's attachments and the upload control. */
export function AttachmentPanel({
  store,
  onClose,
}: AttachmentPanelProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const sessionId = state.sessionId;
  useEffect(() => {
    void store.open(sessionId);
  }, [store, sessionId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className={settingsCss.overlay} role="presentation">
      <div className={settingsCss.mask} aria-hidden="true" onClick={onClose} />
      <div className={settingsCss.panel} role="dialog" aria-modal="true">
        <nav className={settingsCss.nav}>
          <div className={settingsCss.navTitle}>Attachments</div>
        </nav>
        <div className={settingsCss.content}>
          <div className={settingsCss.header}>
            <div className={settingsCss.actions}>
              <input
                ref={fileInput}
                type="file"
                hidden
                aria-label="Attach a file"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file === undefined) return;
                  void store.upload(file);
                  event.target.value = "";
                }}
              />
              <button
                type="button"
                className={fileCardCss.body}
                disabled={state.uploading || sessionId === ""}
                onClick={() => fileInput.current?.click()}
              >
                {state.uploading ? "Uploading…" : "Attach a file"}
              </button>
            </div>
            <button
              type="button"
              className={settingsCss.close}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
              <span className={settingsCss.hiddenLabel}>Close</span>
            </button>
          </div>
          <div className={settingsCss.options}>
            {state.error !== "" && (
              <p className={fileCardCss.meta} role="alert">
                {state.error}
              </p>
            )}
            {state.notice !== "" && (
              <p className={fileCardCss.meta}>{state.notice}</p>
            )}
            {state.loading ? (
              <p className={fileCardCss.meta}>Loading attachments…</p>
            ) : state.rows.length === 0 ? (
              <p className={fileCardCss.meta}>
                No files attached to this session.
              </p>
            ) : (
              <div>
                {state.rows.map((row) => (
                  <div className={fileCardCss.card} key={row.attachmentId}>
                    <span className={fileCardCss.icon}>
                      <StateDot
                        state={row.status === "generated" ? "done" : "idle"}
                      />
                    </span>
                    <span className={fileCardCss.body}>
                      <span className={fileCardCss.name}>{row.filename}</span>
                      <span className={fileCardCss.meta}>
                        <Tag tone="quiet">{row.kind}</Tag>{" "}
                        {attachmentStatusLabel(row.status)} ·{" "}
                        {formatBytes(row.size)}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={fileCardCss.retry}
                      onClick={() => {
                        void store
                          .download(row.attachmentId)
                          .then((url) => {
                            const link = document.createElement("a");
                            link.href = url;
                            link.download = row.filename;
                            document.body.appendChild(link);
                            link.click();
                            link.remove();
                            setTimeout(() => URL.revokeObjectURL(url), 1000);
                          })
                          .catch((error) => {
                            store.reportError(error);
                          });
                      }}
                    >
                      Download
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
