// The composer card (dsh `ui-conversation` `InputBar`), rebuilt over the
// OpenSAC Core.
//
// The card surface, 28px radius, elevation, toolbar row, 28px attach circle,
// and the 34px info-fill send orb are all the vendored upstream sheet
// (`webui/vendored/screens/conversation/InputBar.module.css`). OpenSAC's text
// surface is a plain textarea rather than the upstream Lexical editor, but it
// inherits the same class so it keeps the card's typography and line rhythm.

import { useEffect, useRef, useState } from "react";

import { TextShimmer } from "../../vendored/primitives/TextShimmer.tsx";
import { IconPlusOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import inputCss from "../../vendored/screens/conversation/InputBar.module.css";
import type { CorePreparedInput } from "../core-client.ts";

/** Props for the composer card. */
export interface ComposerProps {
  draft: string;
  running: boolean;
  /** True while the run is parked, so the card refuses new input. */
  blocked?: boolean;
  hero?: boolean;
  attachments: CorePreparedInput[];
  onDraft: (draft: string) => void;
  onAttach: (input: {
    name: string;
    mediaType: string;
    contentBase64: string;
  }) => Promise<void>;
  onRemoveAttachment: (resourceId: string) => void;
  onSend: (text: string) => void;
  onCancel: () => void;
}

/** Renders the composer card in dsh's geometry. */
export function Composer(props: ComposerProps): React.ReactNode {
  const [value, setValue] = useState(props.draft);
  const [uploading, setUploading] = useState(false);
  // A browser-side read failure never reaches the store, so the composer owns
  // that one message; `input.prepare` failures arrive through `state.error`.
  const [attachError, setAttachError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setValue(props.draft);
  }, [props.draft]);

  // Grow with the draft up to the card's cap (the sheet's .scroll caps it).
  useEffect(() => {
    const node = textarea.current;
    if (node === null) return;
    node.style.height = "auto";
    node.style.height = `${String(node.scrollHeight)}px`;
  }, [value]);

  const empty = value.trim() === "";
  return (
    <div
      className={`${inputCss.root} ${props.hero === true ? inputCss.hero : ""}`}
    >
      <div className={inputCss.card} data-composer-card>
        {props.attachments.length > 0 && (
          <div className={inputCss.accessory}>
            {props.attachments.map((attachment) => (
              <span key={attachment.resourceId} className={inputCss.retry}>
                {attachment.filename}
                <button
                  type="button"
                  aria-label={`Remove ${attachment.filename}`}
                  onClick={() =>
                    props.onRemoveAttachment(attachment.resourceId)
                  }
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className={inputCss.scroll}>
          <div className={inputCss.grow}>
            <textarea
              ref={textarea}
              className={`${inputCss.input} composer-input`}
              rows={1}
              aria-label="Prompt"
              placeholder={
                props.blocked === true
                  ? "Waiting for your answer…"
                  : "Send a prompt…"
              }
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                props.onDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey) return;
                event.preventDefault();
                if (empty || props.blocked === true) return;
                props.onSend(value);
                setValue("");
              }}
            />
          </div>
        </div>
        <div className={inputCss.row}>
          <div className={inputCss.tools}>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              aria-label="Attach files"
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = "";
                if (files.length === 0) return;
                setUploading(true);
                setAttachError("");
                void (async () => {
                  try {
                    for (const file of files) {
                      await props.onAttach({
                        name: file.name,
                        mediaType: file.type || "application/octet-stream",
                        contentBase64: await fileToBase64(file),
                      });
                    }
                  } catch (error) {
                    // The file never reached the store, so there is nothing
                    // staged to report: say which read failed instead.
                    setAttachError(
                      error instanceof Error
                        ? error.message
                        : "Could not attach that file.",
                    );
                  } finally {
                    setUploading(false);
                  }
                })();
              }}
            />
            <button
              type="button"
              className={inputCss.add}
              aria-label="Attach files"
              disabled={props.running || uploading || props.blocked === true}
              onClick={() => fileInput.current?.click()}
            >
              <IconPlusOutlineMedium size={14} />
            </button>
          </div>
          <div className={inputCss.trailing}>
            <div className={inputCss.standardControls}>
              {uploading ? (
                <TextShimmer active className={inputCss.select}>
                  Attaching…
                </TextShimmer>
              ) : attachError !== "" ? (
                <span
                  className={inputCss.select}
                  role="alert"
                  title={attachError}
                >
                  {attachError}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className={inputCss.primary}
              aria-label={props.running ? "Stop" : "Send"}
              disabled={
                props.running
                  ? false
                  : empty || uploading || props.blocked === true
              }
              onClick={() => {
                if (props.running) {
                  props.onCancel();
                  return;
                }
                if (empty || props.blocked === true) return;
                props.onSend(value);
                setValue("");
              }}
            >
              {props.running ? (
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                  <rect
                    x="3"
                    y="3"
                    width="10"
                    height="10"
                    rx="3"
                    fill="currentColor"
                  />
                </svg>
              ) : (
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                  <path
                    d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
                    fill="currentColor"
                  />
                </svg>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Reads one browser file as the base64 payload `input.prepare` takes. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(reader.error ?? new Error(`could not read ${file.name}`));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error(`could not read ${file.name}`));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}
