// The session sidebar (W4).
//
// It renders the persisted sessions the Core projected and the two mutations the
// Core's session lifecycle allows from a front end: open one, delete one. New
// sessions are not created here — the Core mints the persisted identity when the
// first prompt is accepted, so "New session" only clears the selection.
//
// The sidebar owns presentation only: the list, the selection, and the pending
// deletion all live in the store.

import { useSyncExternalStore } from "react";

import { Button } from "../vendored/primitives/Button.tsx";
import { StateDot } from "../vendored/primitives/StateDot.tsx";
import type { SessionListStore, SessionRow } from "./session-store.ts";

/** Props for the sidebar. */
export interface SessionSidebarProps {
  store: SessionListStore;
  /** Called when the user picks a session, so the shell can resume it. */
  onSelect: (sessionId: string) => void;
  /** Called when the user asks for a brand-new conversation. */
  onNew: () => void;
}

/** Renders the session list: new conversation, rows, and delete. */
export function SessionSidebar({
  store,
  onSelect,
  onNew,
}: SessionSidebarProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  return (
    <aside className="sidebar">
      <header className="sidebar-header">
        <h2>Sessions</h2>
        <Button variant="toolbar" size="sm" type="button" onClick={onNew}>
          New
        </Button>
      </header>
      {state.loading && <p className="sidebar-note">Loading…</p>}
      {state.error !== "" && (
        <p className="sidebar-error" role="alert">
          {state.error}
        </p>
      )}
      {!state.loading && state.rows.length === 0 && (
        <p className="sidebar-note">No persisted sessions yet.</p>
      )}
      <ul className="sidebar-list">
        {state.rows.map((row) => (
          <SessionItem
            key={row.sessionId}
            row={row}
            active={row.sessionId === state.activeSessionId}
            onSelect={() => onSelect(row.sessionId)}
            onDelete={() => void store.remove(row.sessionId)}
          />
        ))}
      </ul>
    </aside>
  );
}

/** Props for one session row. */
interface SessionItemProps {
  row: SessionRow;
  active: boolean;
  onSelect: () => void;
  onDelete: () => void;
}

/** Renders one persisted session: its preview, its age, and its delete. */
function SessionItem({
  row,
  active,
  onSelect,
  onDelete,
}: SessionItemProps): React.ReactNode {
  return (
    <li className={active ? "sidebar-item is-active" : "sidebar-item"}>
      <button
        type="button"
        className="sidebar-item-button"
        aria-current={active ? "true" : undefined}
        onClick={onSelect}
      >
        <StateDot state={active ? "ongoing" : "idle"} />
        <span className="sidebar-item-body">
          <span className="sidebar-item-preview">
            {row.preview === "" ? "(empty session)" : row.preview}
          </span>
          <span className="sidebar-item-meta">
            {row.messageCount} message{row.messageCount === 1 ? "" : "s"}
            {row.modTime === "" ? "" : ` · ${formatWhen(row.modTime)}`}
          </span>
        </span>
      </button>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        aria-label={`Delete session ${row.sessionId}`}
        onClick={onDelete}
      >
        Delete
      </Button>
    </li>
  );
}

/** Renders one ISO timestamp as a local date and time. */
function formatWhen(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString();
}
