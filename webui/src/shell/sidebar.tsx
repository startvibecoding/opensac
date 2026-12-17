// The sidebar column (dsh `ui-sidebar` `SidebarRoot`), rebuilt over the OpenSAC
// session projection.
//
// The column geometry, rail collapse, brand row, New Session bar, and footer
// seat all come from the vendored upstream sheet
// (`webui/vendored/screens/sidebar/SidebarRoot.module.css`); the session list
// rows come from the vendored `workspace/Rows.module.css` and
// `workspace/WorkspaceBrowser.module.css`. This file supplies the OpenSAC
// content: every persisted session across workspaces, grouped by Core projects
// and workspaces, with the lifecycle mutations a front end may ask for.

import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useSyncExternalStore } from "react";

import { StateDot } from "../../vendored/primitives/StateDot.tsx";
import { Button } from "../../vendored/primitives/Button.tsx";
import { Modal } from "../../vendored/primitives/Modal.tsx";
import {
  IconBranchOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFolderCloseMedium,
  IconFolderOpenMedium,
  IconNewChatOutlineMedium,
  IconPanelLeftOutlineRegular,
  IconPersonalizationOutlineMedium,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconProjectAddOutlineMedium,
  IconSearchOutlineRegular,
  IconSettingsOutlineMedium,
  IconTrashOutlineRegular,
} from "../../vendored/primitives/icons/index.tsx";
import sidebarCss from "../../vendored/screens/sidebar/SidebarRoot.module.css";
import rowsCss from "../../vendored/screens/workspace/Rows.module.css";
import browserCss from "../../vendored/screens/workspace/WorkspaceBrowser.module.css";
import type { SidebarToggle } from "./app_frame.tsx";
import type {
  ProjectRow,
  SessionListStore,
  SessionRow,
} from "../session-store.ts";
import type { DshPluginRuntime } from "../dsh-plugin-runtime.ts";
import { DshSlot, useDshSlotEntries } from "./dsh_slots.tsx";

/** Props for the sidebar occupant. */
export interface SidebarProps {
  store: SessionListStore;
  toggle: SidebarToggle;
  /** Called when the user picks a session, so the shell can open its tab. */
  onSelect: (sessionId: string, workDir?: string) => void;
  /** Called when the user asks for a brand-new conversation. */
  onNew: () => void;
  /** Opens a new conversation in one specific workspace. */
  onNewInWorkDir?: (workDir: string) => void;
  /** Called after a persisted session is deleted. */
  onDeleted?: (sessionId: string) => void;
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
  /** Session ids with a currently live run in this WebUI tab. */
  runningSessionIds?: readonly string[];
  /** Session ids that have an open conversation tab. */
  openSessionIds?: readonly string[];
}

type NamingDialog =
  | { kind: "new-project"; projectId?: string; initial: string }
  | { kind: "rename-project"; projectId: string; initial: string };

/**
 * Renders the sidebar column: brand row, New Session bar, project/workspace
 * session groups, and the settings footer seat, in dsh's own geometry.
 */
export function Sidebar({
  store,
  toggle,
  onSelect,
  onNew,
  onNewInWorkDir,
  onDeleted,
  onSettings,
  onPlugins,
  webuiPlugins,
  activePanelId = "",
  onSelectPanel,
  runningSessionIds = [],
  openSessionIds = [],
}: SidebarProps): ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<NamingDialog | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >({});
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<
    Record<string, boolean>
  >({});
  const panelEntries = useDshSlotEntries(webuiPlugins, "sidebar.panellist");
  const wide = !toggle.collapsed;
  const normalized = query.trim().toLocaleLowerCase();
  const runningSet = useMemo(
    () => new Set(runningSessionIds),
    [runningSessionIds],
  );
  const openSet = useMemo(() => new Set(openSessionIds), [openSessionIds]);

  useEffect(() => {
    if (menuSessionId === null) return;
    const close = (event: PointerEvent): void => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(".session-action-menu, .session-menu-trigger") !== null
      ) {
        return;
      }
      setMenuSessionId(null);
    };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [menuSessionId]);

  const projectNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const project of state.projects) names.set(project.id, project.name);
    return names;
  }, [state.projects]);

  const rows = useMemo(() => {
    return state.rows.filter((row) => {
      if (normalized === "") return true;
      const title = row.title ?? "";
      const project = row.projectId
        ? (projectNames.get(row.projectId) ?? "")
        : "";
      return [row.preview, title, row.sessionId, row.workDir, project].some(
        (value) => value.toLocaleLowerCase().includes(normalized),
      );
    });
  }, [state.rows, projectNames, normalized]);

  const projectGroups = useMemo(() => {
    const groups = state.projects.map((project) => ({
      project,
      rows: rows.filter((row) => row.projectId === project.id).sort(byRecent),
    }));
    return groups;
  }, [state.projects, rows]);

  const workspaceGroups = useMemo(() => {
    const known = new Set(projectNames.keys());
    const ungrouped = rows
      .filter((row) => !row.projectId || !known.has(row.projectId))
      .sort(byRecent);
    const map = new Map<string, SessionRow[]>();
    // Always show the current default workspace so a new project can be
    // started there even when it has no sessions yet.
    if (state.workDir !== "") map.set(state.workDir, []);
    for (const row of ungrouped) {
      const list = map.get(row.workDir) ?? [];
      list.push(row);
      map.set(row.workDir, list);
    }
    return [...map.entries()]
      .map(([workDir, list]) => ({ workDir, rows: list.sort(byRecent) }))
      .sort((left, right) => {
        if (left.workDir === state.workDir) return -1;
        if (right.workDir === state.workDir) return 1;
        const leftTime = left.rows[0]?.modTime ?? "";
        const rightTime = right.rows[0]?.modTime ?? "";
        return (
          rightTime.localeCompare(leftTime) ||
          left.workDir.localeCompare(right.workDir)
        );
      });
  }, [rows, projectNames, state.workDir]);

  const openDialog = (next: NamingDialog): void => {
    setMenuSessionId(null);
    setDialog(next);
    setNameDraft(next.initial);
  };

  const submitDialog = async (): Promise<void> => {
    if (dialog === null) return;
    const name = nameDraft.trim();
    if (name === "") return;
    const current = dialog;
    setDialog(null);
    setNameDraft("");
    if (current.kind === "new-project") {
      await store.createProject(name);
      return;
    }
    await store.renameProject(current.projectId, name);
  };

  const deleteProject = (project: ProjectRow): void => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Delete project "${project.name}"? Its sessions become ungrouped.`,
      )
    ) {
      return;
    }
    void store.deleteProject(project.id);
  };

  const deleteSession = async (row: SessionRow): Promise<void> => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Delete session ${shortSession(row.sessionId)}?`)
    ) {
      return;
    }
    await store.remove(row.sessionId);
    onDeleted?.(row.sessionId);
  };

  const renderSessionRow = (row: SessionRow): ReactNode => {
    const active = row.sessionId === state.activeSessionId;
    const running =
      runningSet.has(row.sessionId) ||
      row.execution?.running === true ||
      row.execution?.busy === true;
    return (
      <div className="session-row-wrap" key={row.sessionId}>
        <div
          className={`${rowsCss.sessionRow} ${active ? rowsCss.menuOpen : ""}`}
          role="treeitem"
          aria-selected={active}
          aria-current={active ? "true" : undefined}
          data-running={running ? "true" : undefined}
          data-open-tab={openSet.has(row.sessionId) ? "true" : undefined}
          onClick={() => onSelect(row.sessionId, row.workDir)}
          style={
            active
              ? { background: "var(--osaw-alias-interactive-bg-hover)" }
              : undefined
          }
        >
          <span className={rowsCss.slot}>
            <StateDot state={running || active ? "ongoing" : "idle"} />
          </span>
          <span
            className={rowsCss.title}
            title={`${row.workDir}${row.projectId ? ` · ${projectNames.get(row.projectId) ?? row.projectId}` : ""}`}
          >
            {row.title || row.preview || "New session"}
          </span>
          {row.pinned === true && (
            <span className={rowsCss.pinIndicator} title="Pinned">
              <IconPinOutlineRegular size={12} />
            </span>
          )}
          <span className={rowsCss.time}>{formatWhen(row.modTime)}</span>
          <span className={rowsCss.rowActions}>
            <button
              type="button"
              className={rowsCss.iconButton}
              aria-label={`Fork session ${row.sessionId}`}
              title="Fork session"
              onClick={(event) => {
                event.stopPropagation();
                void store.fork(row.sessionId);
              }}
            >
              <IconBranchOutlineRegular size={16} />
            </button>
            <button
              type="button"
              className={`${rowsCss.iconButton} session-menu-trigger`}
              aria-label={`Session actions ${row.sessionId}`}
              title="Move to project / pin"
              aria-expanded={menuSessionId === row.sessionId}
              onClick={(event) => {
                event.stopPropagation();
                setMenuSessionId((current) =>
                  current === row.sessionId ? null : row.sessionId,
                );
              }}
            >
              <IconEllipsisOutlineRegular size={16} />
            </button>
            <button
              type="button"
              className={rowsCss.iconButton}
              aria-label={`Delete session ${row.sessionId}`}
              title="Delete session"
              onClick={(event) => {
                event.stopPropagation();
                void deleteSession(row);
              }}
            >
              <IconTrashOutlineRegular size={16} />
            </button>
          </span>
        </div>
        {menuSessionId === row.sessionId && (
          <div
            className="session-action-menu"
            role="menu"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="session-action-menu-item"
              onClick={() => {
                setMenuSessionId(null);
                void store.setSessionMeta(row.sessionId, {
                  pinned: row.pinned !== true,
                });
              }}
            >
              {row.pinned === true ? "Unpin session" : "Pin session"}
            </button>
            <div className="session-action-menu-label">Move to project</div>
            {state.projects.map((project) => (
              <button
                key={project.id}
                type="button"
                className="session-action-menu-item"
                disabled={row.projectId === project.id}
                onClick={() => {
                  setMenuSessionId(null);
                  void store.setSessionMeta(row.sessionId, {
                    projectId: project.id,
                  });
                }}
              >
                {project.name}
              </button>
            ))}
            {row.projectId !== undefined && (
              <button
                type="button"
                className="session-action-menu-item"
                onClick={() => {
                  setMenuSessionId(null);
                  void store.setSessionMeta(row.sessionId, {
                    projectId: null,
                  });
                }}
              >
                Ungrouped
              </button>
            )}
            <button
              type="button"
              className="session-action-menu-item"
              onClick={() =>
                openDialog({
                  kind: "new-project",
                  initial: "",
                })
              }
            >
              New project…
            </button>
          </div>
        )}
      </div>
    );
  };

  const totalRows = rows.length;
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
                  placeholder="Search sessions, workspaces, projects"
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
                  <button
                    type="button"
                    className={browserCss.searchButton}
                    aria-label="New project"
                    title="New project"
                    onClick={() =>
                      openDialog({ kind: "new-project", initial: "" })
                    }
                  >
                    <IconProjectAddOutlineMedium size={16} />
                  </button>
                </div>
              </>
            )}
          </div>
          <div className={browserCss.listArea}>
            <div className={browserCss.treeBody}>
              <div className={`${browserCss.list} ${browserCss.flatList}`}>
                {state.loading && totalRows === 0 && (
                  <div className={browserCss.searchStatus}>Loading…</div>
                )}
                {state.error !== "" && (
                  <div className={browserCss.searchStatus} role="alert">
                    {state.error}
                  </div>
                )}
                {totalRows === 0 &&
                  !state.loading &&
                  state.error === "" &&
                  state.projects.length === 0 && (
                    <div className={browserCss.empty}>
                      {normalized === ""
                        ? "No sessions yet."
                        : "No sessions match that search."}
                    </div>
                  )}

                {projectGroups.length > 0 && (
                  <div className="sidebar-group-list">
                    <div className="sidebar-group-heading">
                      <span>Projects</span>
                    </div>
                    {projectGroups.map(({ project, rows: projectRows }) => {
                      const collapsed =
                        collapsedProjects[project.id] === true &&
                        normalized === "";
                      return (
                        <div className="sidebar-project-group" key={project.id}>
                          <div
                            className={`${rowsCss.projectRow} sidebar-project-row`}
                          >
                            <button
                              type="button"
                              className="sidebar-group-toggle"
                              aria-expanded={!collapsed}
                              onClick={() =>
                                setCollapsedProjects((current) => ({
                                  ...current,
                                  [project.id]: !collapsed,
                                }))
                              }
                            >
                              {collapsed ? (
                                <IconChevronRightOutlineRegular size={12} />
                              ) : (
                                <IconChevronDownOutlineRegular size={12} />
                              )}
                              <IconFolderOpenMedium size={14} />
                              <span className="sidebar-group-title">
                                {project.name}
                              </span>
                              <span className="sidebar-group-count">
                                {projectRows.length}
                              </span>
                            </button>
                            <span className={rowsCss.rowActions}>
                              <button
                                type="button"
                                className={rowsCss.iconButton}
                                aria-label={`Rename project ${project.name}`}
                                title="Rename project"
                                onClick={() =>
                                  openDialog({
                                    kind: "rename-project",
                                    projectId: project.id,
                                    initial: project.name,
                                  })
                                }
                              >
                                <IconEditOutlineRegular size={14} />
                              </button>
                              <button
                                type="button"
                                className={rowsCss.iconButton}
                                aria-label={`Delete project ${project.name}`}
                                title="Delete project"
                                onClick={() => deleteProject(project)}
                              >
                                <IconTrashOutlineRegular size={14} />
                              </button>
                            </span>
                          </div>
                          {!collapsed &&
                            (projectRows.length > 0 ? (
                              projectRows.map(renderSessionRow)
                            ) : (
                              <p className="sidebar-group-empty">No sessions</p>
                            ))}
                        </div>
                      );
                    })}
                  </div>
                )}

                {workspaceGroups.length > 0 && (
                  <div className="sidebar-group-list">
                    <div className="sidebar-group-heading">
                      <span>Workspaces</span>
                    </div>
                    {workspaceGroups.map(({ workDir, rows: workspaceRows }) => {
                      const collapsed =
                        collapsedWorkspaces[workDir] === true &&
                        normalized === "";
                      return (
                        <div className="sidebar-project-group" key={workDir}>
                          <div
                            className={`${rowsCss.projectRow} sidebar-project-row`}
                          >
                            <button
                              type="button"
                              className="sidebar-group-toggle"
                              aria-expanded={!collapsed}
                              title={workDir}
                              onClick={() =>
                                setCollapsedWorkspaces((current) => ({
                                  ...current,
                                  [workDir]: !collapsed,
                                }))
                              }
                            >
                              {collapsed ? (
                                <IconChevronRightOutlineRegular size={12} />
                              ) : (
                                <IconChevronDownOutlineRegular size={12} />
                              )}
                              <IconFolderCloseMedium size={14} />
                              <span className="sidebar-group-title">
                                {workspaceName(workDir)}
                              </span>
                              <span className="sidebar-group-count">
                                {workspaceRows.length}
                              </span>
                            </button>
                            <span className={rowsCss.rowActions}>
                              {onNewInWorkDir !== undefined && (
                                <button
                                  type="button"
                                  className={rowsCss.iconButton}
                                  aria-label={`New session in ${workDir}`}
                                  title="New session in this workspace"
                                  onClick={() => onNewInWorkDir(workDir)}
                                >
                                  <IconPlusOutlineRegular size={14} />
                                </button>
                              )}
                            </span>
                          </div>
                          {!collapsed &&
                            (workspaceRows.length > 0 ? (
                              workspaceRows.map(renderSessionRow)
                            ) : (
                              <p className="sidebar-group-empty">
                                No sessions yet
                              </p>
                            ))}
                        </div>
                      );
                    })}
                  </div>
                )}

                {normalized !== "" &&
                  totalRows === 0 &&
                  state.projects.length === 0 && (
                    <div className={browserCss.empty}>
                      No sessions match that search.
                    </div>
                  )}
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

      <Modal
        open={dialog !== null}
        onClose={() => {
          setDialog(null);
          setNameDraft("");
        }}
        title={
          dialog?.kind === "rename-project" ? "Rename project" : "New project"
        }
        description={
          dialog?.kind === "rename-project"
            ? "Project names are shared with ACP and Desktop projections."
            : "Group sessions across workspaces into a project."
        }
        closeLabel="Close project dialog"
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setDialog(null);
                setNameDraft("");
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={nameDraft.trim() === ""}
              onClick={() => void submitDialog()}
            >
              {dialog?.kind === "rename-project" ? "Rename" : "Create"}
            </Button>
          </>
        }
      >
        <input
          className="plugin-input"
          aria-label="Project name"
          placeholder="Project name"
          value={nameDraft}
          data-modal-autofocus=""
          maxLength={80}
          onChange={(event) => setNameDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submitDialog();
            }
          }}
        />
      </Modal>
    </div>
  );
}

function byRecent(left: SessionRow, right: SessionRow): number {
  return right.modTime.localeCompare(left.modTime);
}

/** Shows the final path segment as a workspace label, keeping root paths clear. */
function workspaceName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed === "") return path;
  const normalized = trimmed.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  const base = index === -1 ? normalized : normalized.slice(index + 1);
  return base === "" ? normalized : base;
}

function shortSession(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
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
