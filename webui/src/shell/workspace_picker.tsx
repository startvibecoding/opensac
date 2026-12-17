// Workspace picker dialog for a new WebUI session.
//
// The dialog only presents host directory listings returned by the Core
// (`manage.workspace.browse`) and hands the chosen absolute path back to the
// shell. It owns no filesystem policy and invents no directory facts.

import { useEffect, useRef, useState } from "react";

import { Button } from "../../vendored/primitives/Button.tsx";
import { Modal } from "../../vendored/primitives/Modal.tsx";
import type { CoreWorkspaceListing } from "../core-client.ts";
import heroCss from "../../vendored/screens/conversation/HeroShell.module.css";

export interface WorkspacePickerProps {
  open: boolean;
  currentPath: string;
  onClose: () => void;
  browse: (path?: string) => Promise<CoreWorkspaceListing>;
  onChoose: (path: string) => void | Promise<void>;
  /** Optional host-native notice (for example why the native chooser failed). */
  externalError?: string;
}

export function WorkspacePicker({
  open,
  currentPath,
  onClose,
  browse,
  onChoose,
  externalError,
}: WorkspacePickerProps): React.ReactNode {
  const [listing, setListing] = useState<CoreWorkspaceListing | null>(null);
  const [input, setInput] = useState(currentPath);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const sequence = useRef(0);

  const navigate = async (path?: string): Promise<void> => {
    if (choosing) return;
    const ticket = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const next = await browse(path);
      if (ticket !== sequence.current) return;
      setListing(next);
      setInput(next.path);
    } catch (caught) {
      if (ticket !== sequence.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (ticket === sequence.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setError("");
    setListing(null);
    setInput(currentPath);
    void navigate(currentPath);
    // `browse` is expected to be a stable callback from the shell.
  }, [open, currentPath]);

  const choose = async (path: string): Promise<void> => {
    const target = path.trim();
    if (target === "" || choosing || loading) return;
    setChoosing(true);
    setError("");
    try {
      const resolved = await browse(target);
      setListing(resolved);
      setInput(resolved.path);
      await onChoose(resolved.path);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setChoosing(false);
    }
  };

  const busy = loading || choosing;
  const shownError = error !== "" ? error : (externalError ?? "");
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Choose workspace"
      description="Pick the working directory this new session will start in."
      closeLabel="Close workspace picker"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || input.trim() === ""}
            onClick={() => void choose(input)}
          >
            Use this directory
          </Button>
        </>
      }
    >
      <div className="workspace-picker">
        <form
          className="workspace-picker-path"
          onSubmit={(event) => {
            event.preventDefault();
            void navigate(input);
          }}
        >
          <input
            className={heroCss.modalInput}
            aria-label="Workspace path"
            placeholder="/path/to/project"
            value={input}
            data-modal-autofocus=""
            onChange={(event) => setInput(event.target.value)}
          />
          <Button variant="outline" type="submit" disabled={busy}>
            Open
          </Button>
        </form>
        {shownError !== "" && (
          <div className={heroCss.modalError} role="alert">
            {shownError}
          </div>
        )}
        <div className="workspace-picker-current">
          <span>Current</span>
          <code>{listing?.path ?? currentPath}</code>
        </div>
        <div className="workspace-picker-nav">
          <Button
            variant="outline"
            disabled={busy || listing === null || listing.parent === null}
            onClick={() => void navigate(listing?.parent ?? undefined)}
          >
            Up
          </Button>
          {listing?.home !== null && listing?.home !== undefined && (
            <Button
              variant="outline"
              disabled={busy || listing.home === listing.path}
              onClick={() => void navigate(listing.home ?? undefined)}
            >
              Home
            </Button>
          )}
          {loading && (
            <span className="workspace-picker-status" role="status">
              Loading…
            </span>
          )}
        </div>
        <div
          className="workspace-directory-list"
          role="listbox"
          aria-label="Subdirectories"
        >
          {!loading && listing !== null && listing.directories.length === 0 && (
            <div className="workspace-picker-empty">
              No subdirectories here. Use this directory or type a path above.
            </div>
          )}
          {listing?.directories.map((directory) => (
            <button
              key={directory.path}
              type="button"
              role="option"
              aria-selected="false"
              className="workspace-directory-row"
              disabled={busy}
              onClick={() => void navigate(directory.path)}
              onDoubleClick={() => void choose(directory.path)}
            >
              {directory.name}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
