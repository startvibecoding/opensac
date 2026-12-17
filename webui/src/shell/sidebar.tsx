// The sidebar column (dsh `ui-sidebar` `SidebarRoot`), rebuilt over the OpenSAC
// session projection.
//
// The column geometry, rail collapse, brand row, New Session bar, and footer
// seat all come from the vendored upstream sheet
// (`webui/vendored/screens/sidebar/SidebarRoot.module.css`); the session list
// rows come from the vendored `workspace/Rows.module.css` and
// `workspace/WorkspaceBrowser.module.css`. This file supplies the OpenSAC
// content: the persisted sessions the Core projected, and the two lifecycle
// mutations a front end may ask for (open, delete).

import { useMemo, useState, useSyncExternalStore } from "react";

import { StateDot } from "../../vendored/primitives/StateDot.tsx";
import {
  IconBranchOutlineRegular,
  IconNewChatOutlineMedium,
  IconPanelLeftOutlineRegular,
  IconPersonalizationOutlineMedium,
  IconSearchOutlineRegular,
  IconSettingsOutlineMedium,
  IconTrashOutlineRegular,
} from "../../vendored/primitives/icons/index.tsx";
import sidebarCss from "../../vendored/screens/sidebar/SidebarRoot.module.css";
import rowsCss from "../../vendored/screens/workspace/Rows.module.css";
import browserCss from "../../vendored/screens/workspace/WorkspaceBrowser.module.css";
import type { SidebarToggle } from "./app_frame.tsx";
import type { SessionListStore, SessionRow } from "../session-store.ts";
import type { DshPluginRuntime } from "../dsh-plugin-runtime.ts";
import { DshSlot, useDshSlotEntries } from "./dsh_slots.tsx";

/** Props for the sidebar occupant. */
export interface SidebarProps {
  store: SessionListStore;
  toggle: SidebarToggle;
  /** Called when the user picks a session, so the shell can resume it. */
  onSelect: (sessionId: string) => void;
  /** Called when the user asks for a brand-new conversation. */
  onNew: () => void;
  /** Opens the settings overlay. */
  onSettings: () => void;
  /** Opens the settings overlay at its Plugins section. */
  onPlugins?: () => void;
  /** DSH WebUI client plugin runtime for footer/panel slots. */
  webuiPlugins?: DshPluginRuntime;
  /** Active dsh `main` panel id, or empty for the conversation. */
  activePanelId?: string;
  /** Selects (or toggles) one dsh `main` panel from `sidebar.panellist`. */
  onSelectPanel?: (panelId: string) => void;
}

/**
 * Renders the sidebar column: brand row, New Session bar, the session list, and
 * the settings footer seat, in dsh's own geometry.
 */
export function Sidebar({
  store,
  toggle,
  onSelect,
  onNew,
  onSettings,
  onPlugins,
  webuiPlugins,
  activePanelId = "",
  onSelectPanel,
}: SidebarProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const panelEntries = useDshSlotEntries(webuiPlugins, "sidebar.panellist");
  const wide = !toggle.collapsed;
  const normalized = query.trim().toLocaleLowerCase();
  // A page load opens a conversation immediately, which mints an empty Core
  // session. Those rows are not useful history; keep the list to sessions with
  // content plus whatever is currently selected.
  const rows = useMemo(
    () =>
      state.rows.filter(
        (row) =>
          (row.sessionId === state.activeSessionId ||
            row.messageCount > 0 ||
            row.preview !== "") &&
          (normalized === "" ||
            row.preview.toLocaleLowerCase().includes(normalized) ||
            row.sessionId.toLocaleLowerCase().includes(normalized)),
      ),
    [state.rows, state.activeSessionId, normalized],
  );

  return (
    <div
      className={`${sidebarCss.root} ${wide ? "" : sidebarCss.collapsed}`}
      data-opensac-sidebar-root=""
    >
      <div className={sidebarCss.logoRow} data-window-drag>
        {wide && (
          <span className={sidebarCss.brand}>
            <span className={sidebarCss.brandIdentity} aria-hidden="true">
              <span className={sidebarCss.brandName}>
                <span className={sidebarCss.fallbackBrandName}>OpenSAC</span>
              </span>
            </span>
          </span>
        )}
        <button
          type="button"
          className={`${sidebarCss.iconButton} ${sidebarCss.toggle}`}
          aria-label={wide ? "Collapse sidebar" : "Expand sidebar"}
          onClick={toggle.toggle}
        >
          <IconPanelLeftOutlineRegular size={wide ? 16 : 18} />
        </button>
      </div>

      <button
        type="button"
        className={sidebarCss.newSession}
        aria-label="New session"
        onClick={onNew}
      >
        <span className={sidebarCss.newSessionLabelMask}>
          <span className={sidebarCss.newSessionContent}>
            <IconNewChatOutlineMedium size={14} />
            {wide && (
              <span className={sidebarCss.newSessionLabel}>New session</span>
            )}
          </span>
        </span>
      </button>

      <div className={sidebarCss.regionArea}>
        <nav
          className={`${browserCss.root} ${wide ? "" : browserCss.rail}`}
          aria-label="Sessions"
        >
          <div className={browserCss.sectionHeader}>
            {searchOpen && wide ? (
              <label
                className={`${browserCss.search} ${browserCss.searchExpanded}`}
              >
                <button
                  type="button"
                  className={browserCss.searchButton}
                  aria-label="Close session search"
                  onClick={() => {
                    setQuery("");
                    setSearchOpen(false);
                  }}
                >
                  <IconSearchOutlineRegular size={16} />
                </button>
                <input
                  type="search"
                  className={browserCss.searchInput}
                  value={query}
                  placeholder="Search sessions"
                  aria-label="Search sessions"
                  autoFocus
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setQuery("");
                      setSearchOpen(false);
                    }
                  }}
                />
              </label>
            ) : (
              <>
                <span className={browserCss.sectionLabel}>Sessions</span>
                <div className={browserCss.headerActions}>
                  <button
                    type="button"
                    className={browserCss.searchButton}
                    aria-label="Search sessions"
                    aria-pressed={searchOpen}
                    onClick={() => setSearchOpen((open) => !open)}
                  >
                    <IconSearchOutlineRegular size={16} />
                  </button>
                </div>
              </>
            )}
          </div>
          <div className={browserCss.listArea}>
            <div className={browserCss.treeBody}>
              <div className={`${browserCss.list} ${browserCss.flatList}`}>
                {state.loading && rows.length === 0 && (
                  <div className={browserCss.searchStatus}>Loading…</div>
                )}
                {state.error !== "" && (
                  <div className={browserCss.searchStatus} role="alert">
                    {state.error}
                  </div>
                )}
                {!state.loading && rows.length === 0 && state.error === "" && (
                  <div className={browserCss.empty}>
                    {normalized === ""
                      ? "No sessions yet."
                      : "No sessions match that search."}
                  </div>
                )}
                {rows.map((row) => (
                  <SessionItem
                    key={row.sessionId}
                    row={row}
                    active={row.sessionId === state.activeSessionId}
                    onSelect={() => onSelect(row.sessionId)}
                    onFork={() => void store.fork(row.sessionId)}
                    onDelete={() => void store.remove(row.sessionId)}
                  />
                ))}
              </div>
            </div>
          </div>
        </nav>
      </div>

      <div className={sidebarCss.footArea}>
        {panelEntries.length > 0 && (
          <div className={sidebarCss.panelList}>
            {panelEntries.map((entry) => {
              const id = entry.id ?? entry.key ?? "";
              if (id === "") return null;
              const active = id === activePanelId;
              return (
                <button
                  key={`dsh-panel:${entry.pluginId}:${entry.sequence}`}
                  type="button"
                  className={`${sidebarCss.panelRow} ${
                    active ? sidebarCss.panelActive : ""
                  }`}
                  aria-label={panelLabel(entry.label) || id}
                  aria-pressed={active}
                  onClick={() => onSelectPanel?.(active ? "" : id)}
                >
                  <span className={sidebarCss.panelGlyph}>
                    <DshSlot
                      runtime={webuiPlugins}
                      name="sidebar.panellist"
                      entryId={id}
                      ownerProps={{ size: 16, active }}
                    />
                  </span>
                  {wide && (
                    <span className={sidebarCss.panelTitle}>
                      {panelLabel(entry.label) || id}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        <div className={sidebarCss.footerActions}>
          {webuiPlugins !== undefined && (
            <DshSlot
              runtime={webuiPlugins}
              name="sidebar.footer.action"
              ownerProps={{ collapsed: !wide }}
            />
          )}
        </div>
        <div className={sidebarCss.settingsArea}>
          {onPlugins !== undefined && (
            <button
              type="button"
              className={sidebarCss.panelRow}
              aria-label="Plugins"
              onClick={onPlugins}
            >
              <span className={sidebarCss.panelGlyph}>
                <IconPersonalizationOutlineMedium size={16} />
              </span>
              {wide && <span className={sidebarCss.panelTitle}>Plugins</span>}
            </button>
          )}
          <button
            type="button"
            className={sidebarCss.panelRow}
            aria-label="Settings"
            onClick={onSettings}
          >
            <span className={sidebarCss.panelGlyph}>
              <IconSettingsOutlineMedium size={16} />
            </span>
            {wide && <span className={sidebarCss.panelTitle}>Settings</span>}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Resolves a dsh slot label (string or localization thunk). */
function panelLabel(label: string | (() => string) | undefined): string {
  if (typeof label === "string") return label;
  if (typeof label === "function") {
    try {
      return String(label());
    } catch {
      return "";
    }
  }
  return "";
}

/** Renders one persisted session row in dsh's session-row geometry. */
function SessionItem(props: {
  row: SessionRow;
  active: boolean;
  onSelect: () => void;
  onFork: () => void;
  onDelete: () => void;
}): React.ReactNode {
  const { row, active } = props;
  return (
    <div
      className={`${rowsCss.sessionRow} ${active ? rowsCss.menuOpen : ""}`}
      role="treeitem"
      aria-selected={active}
      aria-current={active ? "true" : undefined}
      onClick={props.onSelect}
      style={
        active
          ? { background: "var(--osaw-alias-interactive-bg-hover)" }
          : undefined
      }
    >
      <span className={rowsCss.slot}>
        <StateDot state={active ? "ongoing" : "idle"} />
      </span>
      <span className={rowsCss.title}>
        {row.preview === "" ? "New session" : row.preview}
      </span>
      <span className={rowsCss.time}>{formatWhen(row.modTime)}</span>
      <span className={rowsCss.rowActions}>
        <button
          type="button"
          className={rowsCss.iconButton}
          aria-label={`Fork session ${row.sessionId}`}
          title="Fork session"
          onClick={(event) => {
            event.stopPropagation();
            props.onFork();
          }}
        >
          <IconBranchOutlineRegular size={16} />
        </button>
        <button
          type="button"
          className={rowsCss.iconButton}
          aria-label={`Delete session ${row.sessionId}`}
          title="Delete session"
          onClick={(event) => {
            event.stopPropagation();
            if (window.confirm(`Delete session ${row.sessionId}?`)) {
              props.onDelete();
            }
          }}
        >
          <IconTrashOutlineRegular size={16} />
        </button>
      </span>
    </div>
  );
}

/** Renders one ISO timestamp as a compact local time. */
function formatWhen(iso: string): string {
  if (iso === "") return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const diff = Math.max(0, Date.now() - parsed.getTime());
  if (diff < minute) return "now";
  if (diff < hour) return `${Math.floor(diff / minute)}m`;
  if (diff < day) return `${Math.floor(diff / hour)}h`;
  if (diff < 30 * day) return `${Math.floor(diff / day)}d`;
  return parsed.toLocaleDateString();
}
