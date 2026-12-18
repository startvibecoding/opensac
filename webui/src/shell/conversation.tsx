// The conversation screen (dsh `ui-conversation` skeleton + `ui-chat` flow),
// rebuilt over the OpenSAC Core.
//
// Every layout primitive here is upstream's sheet — the 76px header, the
// scrollport/composer-seat split, the 748px content axis, the user bubble, the
// assistant markdown body, the reasoning disclosure, the tool row's IN/OUT card,
// the running status, and the hero. This file supplies the OpenSAC content: the
// folded transcript rows, the pending-decision card, and the composer.
//
// Rows come from the store's folded transcript, so a replayed history and a live
// stream render identically. The screen owns presentation only.

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "../../vendored/primitives/Button.tsx";
import { DisclosureRow } from "../../vendored/primitives/DisclosureRow.tsx";
import { StateDot } from "../../vendored/primitives/StateDot.tsx";
import { TextShimmer } from "../../vendored/primitives/TextShimmer.tsx";
import {
  TerminalBlock,
  type TerminalBlockLabels,
} from "../../vendored/primitives/TerminalBlock.tsx";
import {
  ReadBlock,
  type ReadBlockLabels,
} from "../../vendored/primitives/ReadBlock.tsx";
import {
  SearchBlock,
  type SearchBlockLabels,
} from "../../vendored/primitives/SearchBlock.tsx";
import {
  DiffBlock,
  type DiffBlockLabels,
} from "../../vendored/primitives/DiffBlock.tsx";
import {
  WebBlock,
  type WebBlockLabels,
} from "../../vendored/primitives/WebBlock.tsx";
import { MarkdownText } from "../../vendored/primitives/markdown/MarkdownText.tsx";
import { ImagePreview } from "../../vendored/primitives/ImagePreview.tsx";
import {
  IconChevronDownOutlineRegular,
  IconCompactOutlineRegular,
  IconFolderOpenRegular,
  IconThinkOutlineRegular,
} from "../../vendored/primitives/icons/index.tsx";
import { workspaceTitleOf } from "../../vendored/utils/workspace-path/index.ts";
import approvalCss from "../../vendored/screens/approval/ApprovalPanel.module.css";
import chatCss from "../../vendored/screens/chat/ChatView.module.css";
import assistantCss from "../../vendored/screens/chat/AssistantMarkdown.module.css";
import messageCss from "../../vendored/screens/chat/MessageItem.module.css";
import reasoningCss from "../../vendored/screens/chat/ReasoningRow.module.css";
import toolCss from "../../vendored/screens/tool/ToolRow.module.css";
import askCss from "../../vendored/screens/tool/AskQuestionCard.module.css";
import convCss from "../../vendored/screens/conversation/ConversationRoot.module.css";
import heroCss from "../../vendored/screens/conversation/HeroShell.module.css";
import queueCss from "../../vendored/screens/conversation/QueueDock.module.css";
import { Composer } from "./composer.tsx";
import { WorkspacePicker } from "./workspace_picker.tsx";
import type { CoreWorkspaceListing } from "../core-client.ts";
import { DshSlot, useDshSlotEntries } from "./dsh_slots.tsx";
import type { DshPluginRuntime, DshSlotEntry } from "../dsh-plugin-runtime.ts";
import type { ConversationStore } from "../store.ts";
import type { PendingDecision, TranscriptRow } from "../transcript.ts";
import { toolSummary } from "../tool_display.ts";
import {
  bashCard,
  diffCard,
  readCard,
  searchCard,
  toolImages,
  webCard,
} from "../tool_cards.ts";

/** The markdown chrome the renderer bakes into its elements (identity-stable). */
const MARKDOWN_LABELS = {
  code: {
    copyLabel: "Copy",
    copiedLabel: "Copied",
    toolbarLabels: {
      codeLabel: "Code",
      wrapLabel: "Wrap",
      unwrapLabel: "No wrap",
    },
  },
  footnotes: "Footnotes",
} as const;

const TERMINAL_LABELS: TerminalBlockLabels = {
  commandLine: (line) => `command line ${String(line)}`,
  signal: (signal) => signal,
  exitCode: (code) => `exit ${String(code)}`,
  noExitCode: "no exit code",
  running: "running",
  failed: "failed",
  done: "done",
  copy: "Copy",
  copied: "Copied",
  noOutput: "No output",
  collapseAria: "Collapse output",
  collapse: "Collapse",
  expandAria: (hidden) => `Show ${String(hidden)} hidden lines`,
  expand: (hidden) => `Show ${String(hidden)} more lines`,
};

const READ_LABELS: ReadBlockLabels = {
  codeLabel: "Code",
  wrapLabel: "Wrap",
  unwrapLabel: "No wrap",
  window: (shown, total) =>
    `Showing ${String(shown)} of ${String(total)} lines`,
  copy: "Copy",
  copied: "Copied",
  collapseAria: "Collapse file",
  expandAria: (hidden) => `Show ${String(hidden)} hidden lines`,
  collapse: "Collapse",
  expand: (hidden) => `Show ${String(hidden)} more lines`,
};

const SEARCH_LABELS: SearchBlockLabels = {
  pathsSummary: (shown, total, truncated) =>
    truncated
      ? `Showing ${String(shown)} / ${String(total)} paths`
      : `${String(shown)} paths`,
  matchesSummary: (shown, total, files, truncated) =>
    truncated
      ? `Showing ${String(shown)} / ${String(total)} matches · ${String(files)} files`
      : `${String(shown)} matches · ${String(files)} files`,
  copy: "Copy",
  copied: "Copied",
  noResults: "No results",
  collapseAria: "Collapse results",
  expandAria: (hidden) => `Show ${String(hidden)} hidden rows`,
  collapse: "Collapse",
  expand: (hidden) => `Show ${String(hidden)} more rows`,
};

const WEB_LABELS: WebBlockLabels = {
  noResults: "No results",
  sourcesTruncated: "Sources truncated",
  http: "HTTP",
  contentTruncated: "Content truncated",
  markdown: MARKDOWN_LABELS,
};

const DIFF_LABELS: DiffBlockLabels = {
  codeLabel: "Diff",
  wrapLabel: "Wrap",
  unwrapLabel: "No wrap",
  copy: "Copy",
  copied: "Copied",
  collapseAria: "Collapse diff",
  expandAria: (hidden) => `Show ${String(hidden)} hidden lines`,
  collapse: "Collapse",
  expand: (hidden) => `Show ${String(hidden)} more lines`,
};

/** One open-session tab projected by the conversation hub. */
export interface ConversationSessionTabView {
  key: string;
  sessionId: string;
  label: string;
  workDir: string;
  running: boolean;
  decisions: number;
  active: boolean;
}

/** Props for the conversation screen. */
export interface ConversationScreenProps {
  store: ConversationStore;
  /** The work directory the session was opened for. */
  workDir: string;
  /** DSH WebUI client plugin runtime for conversation views. */
  webuiPlugins?: DshPluginRuntime;
  /** Open-session tabs; more than one renders the header tab strip. */
  sessionTabs?: readonly ConversationSessionTabView[];
  /** Activates one open-session tab. */
  onSelectTab?: (key: string) => void;
  /** Hides one open-session tab without stopping an in-flight run. */
  onCloseTab?: (key: string) => void;
  /** Opens the Core host's native OS directory chooser. */
  pickWorkspace?: () => Promise<string | null>;
  /** Lists host directories for the in-app fallback picker. */
  browseWorkspace?: (path?: string) => Promise<CoreWorkspaceListing>;
  /** Applies a new working directory and starts a new session there. */
  onChangeWorkDir?: (path: string) => void | Promise<void>;
}

/** Renders one conversation in dsh's skeleton. */
export function ConversationScreen({
  store,
  workDir,
  webuiPlugins,
  sessionTabs = [],
  onSelectTab,
  onCloseTab,
  pickWorkspace,
  browseWorkspace,
  onChangeWorkDir,
}: ConversationScreenProps): React.ReactNode {
  const state = useSync(store);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const canPickWorkspace =
    onChangeWorkDir !== undefined &&
    (pickWorkspace !== undefined || browseWorkspace !== undefined);
  const pickWorkspaceNow = async (): Promise<void> => {
    if (workspaceBusy || !canPickWorkspace) return;
    if (pickWorkspace === undefined) {
      setWorkspaceError("");
      setWorkspaceOpen(true);
      return;
    }
    setWorkspaceBusy(true);
    setWorkspaceError("");
    try {
      const chosen = await pickWorkspace();
      if (chosen !== null && chosen.trim() !== "") {
        await onChangeWorkDir?.(chosen.trim());
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWorkspaceError(message);
      if (browseWorkspace !== undefined) setWorkspaceOpen(true);
    } finally {
      setWorkspaceBusy(false);
    }
  };
  const viewEntries = useDshSlotEntries(webuiPlugins, "conversation.view");
  const toolViews = useDshSlotEntries(webuiPlugins, "tool.call.toolview");
  const [selectedView, setSelectedView] = useState("");
  const activeView =
    selectedView !== "" &&
    viewEntries.some((entry) => entry.id === selectedView)
      ? selectedView
      : "";
  const scroller = useRef<HTMLDivElement>(null);
  const pending = state.decisions[0];
  const approvalReview = state.approvalReviews[0];
  // hero = the blank new-session state; active = anything with content.
  const hero = state.transcript.rows.length === 0 && state.phase === "idle";

  // Session creation/resume is owned by the shell (`index.tsx`): opening here
  // as well minted a second Core session on every page load.
  useEffect(() => {
    const node = scroller.current;
    if (node === null) return;
    node.scrollTop = node.scrollHeight;
  }, [state.transcript.rows.length, state.transcript.sequence]);

  const title = useMemo(() => {
    const firstUser = state.transcript.rows.find(
      (row) => row.kind === "user_text",
    );
    return firstUser?.text.trim() ?? "";
  }, [state.transcript.rows]);

  return (
    <main
      className={convCss.root}
      data-opensac-conversation-root=""
      data-phase={hero ? "hero" : "active"}
    >
      <header
        className={`${convCss.header} ${
          hero && sessionTabs.length <= 1 ? convCss.headerBlank : ""
        }`}
      >
        <div
          className={convCss.headerLeading}
          data-conversation-header-leading=""
        >
          <StateDot
            state={
              state.phase === "running"
                ? "ongoing"
                : state.error !== ""
                  ? "error"
                  : "idle"
            }
          />
        </div>
        <div className={convCss.titleRow}>
          <div className={convCss.titleCluster}>
            <nav className={convCss.crumbs} aria-label="Session">
              <span className={convCss.crumbSeg}>
                <span className={`${convCss.crumb} ${convCss.crumbCurrent}`}>
                  {title === "" ? "New session" : title}
                </span>
              </span>
            </nav>
            <div className={convCss.headerActions}>
              {viewEntries.map((entry) => {
                const id = entry.id ?? "";
                if (id === "") return null;
                const active = id === activeView;
                return (
                  <button
                    key={`dsh-view:${entry.pluginId}:${entry.sequence}`}
                    type="button"
                    className="plugin-view-tab"
                    data-active={active ? "true" : undefined}
                    aria-pressed={active}
                    onClick={() => setSelectedView(active ? "" : id)}
                  >
                    {viewLabel(entry.label) || id}
                  </button>
                );
              })}
            </div>
          </div>
          <div className={convCss.headerUtilities}>
            <span className={convCss.crumb}>{workspaceLabel(workDir)}</span>
          </div>
          <div
            className={convCss.headerCorner}
            data-conversation-header-corner=""
          />
        </div>
        {sessionTabs.length > 1 && (
          <div
            className={`${convCss.tabs} session-tabs`}
            role="tablist"
            aria-label="Open sessions"
          >
            {sessionTabs.map((tab) => (
              <span className="session-tab-entry" key={tab.key}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.active}
                  className={`${convCss.tab} ${
                    tab.active ? convCss.tabActive : ""
                  }`}
                  title={tab.workDir}
                  onClick={() => onSelectTab?.(tab.key)}
                >
                  {tab.running && (
                    <span className="session-tab-dot" aria-hidden="true" />
                  )}
                  {tab.label}
                  {tab.decisions > 0 && (
                    <span
                      className="session-tab-attention"
                      aria-label="needs answer"
                    >
                      !
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="session-tab-close"
                  aria-label={`Close tab ${tab.label}`}
                  title="Close tab (runs keep going in background)"
                  onClick={() => onCloseTab?.(tab.key)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </header>

      <div className={convCss.body} data-conversation-content="">
        <div className={convCss.scrollBody} data-conversation-scroll="">
          <div className={convCss.viewArea}>
            <div className={chatCss.frame}>
              <div className={chatCss.root}>
                <div className={chatCss.scroll} ref={scroller}>
                  <div className={chatCss.column}>
                    {activeView !== "" ? (
                      <div className="plugin-conversation-view">
                        <DshSlot
                          runtime={webuiPlugins}
                          name="conversation.view"
                          entryId={activeView}
                          ownerProps={{
                            sessionId: state.sessionId,
                            workDir,
                          }}
                        />
                      </div>
                    ) : null}
                    {activeView === "" &&
                      state.transcript.rows.map((row) => (
                        <div className={chatCss.flowItem} key={row.id}>
                          <Row
                            row={row}
                            workDir={workDir}
                            runtime={webuiPlugins}
                            toolViews={toolViews}
                          />
                        </div>
                      ))}
                    {state.error !== "" && (
                      <div className={chatCss.flowItem}>
                        <div className={messageCss.turnErrorRow} role="status">
                          <StateDot
                            state="error"
                            className={messageCss.turnErrorDot}
                          />
                          <div className={messageCss.turnErrorCopy}>
                            <span className={messageCss.turnErrorTitle}>
                              Request failed
                            </span>
                            <span className={messageCss.turnErrorMessage}>
                              {state.error}
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                    {state.phase === "running" && (
                      <div className={chatCss.flowItem}>
                        <RunningStatus />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            className={convCss.composerSeat}
            data-composer-seat=""
            data-conversation-region="composer"
          >
            <div
              className={`${convCss.composerStack} ${hero ? convCss.composerHero : ""}`}
            >
              {hero && (
                <div className={heroCss.root}>
                  <div className={heroCss.stack}>
                    <div className={heroCss.headline}>
                      <span className={heroCss.titleGroup}>OpenSAC</span>
                    </div>
                  </div>
                </div>
              )}
              {hero && (
                <div className={convCss.heroWorkspaceRow}>
                  <button
                    type="button"
                    className={heroCss.workspace}
                    disabled={!canPickWorkspace || workspaceBusy}
                    aria-expanded={workspaceOpen}
                    aria-label={`Workspace: ${workDir}. Change workspace`}
                    onClick={() => void pickWorkspaceNow()}
                  >
                    <IconFolderOpenRegular
                      size={16}
                      className={heroCss.folder}
                    />
                    <span className={heroCss.workspaceLabel}>
                      {workspaceLabel(workDir)}
                    </span>
                    <IconChevronDownOutlineRegular
                      size={12}
                      className={heroCss.chevron}
                    />
                  </button>
                </div>
              )}
              {state.queue.length > 0 && <QueueDock items={state.queue} />}
              {approvalReview !== undefined && pending === undefined && (
                <div
                  className="approval-review-status"
                  data-approval-review={approvalReview.requestId}
                  role="status"
                >
                  <span>AI reviewing {approvalReview.toolName || "tool"}…</span>
                  <button
                    type="button"
                    onClick={() =>
                      void store.takeOverApprovalReview(
                        approvalReview.requestId,
                      )
                    }
                  >
                    Take over
                  </button>
                </div>
              )}
              {pending !== undefined ? (
                <DecisionCard
                  decision={pending}
                  onApproval={(requestId, approved) =>
                    void store.answerApproval(requestId, approved)
                  }
                  onQuestion={(requestId, answer) =>
                    void store.answerQuestion(requestId, answer)
                  }
                />
              ) : state.needsPassword ? (
                <PasswordPrompt
                  onSignIn={(password) => void store.signIn(password)}
                />
              ) : (
                <Composer
                  hero={hero}
                  draft={state.draft}
                  running={state.phase === "running"}
                  attachments={state.attachments}
                  onDraft={(draft) => store.setDraft(draft)}
                  onAttach={(input) => store.attach(input)}
                  onRemoveAttachment={(resourceId) =>
                    store.removeAttachment(resourceId)
                  }
                  onSend={(text) => void store.send(text)}
                  onCancel={() => void store.cancel()}
                />
              )}
            </div>
          </div>
        </div>
      </div>
      {browseWorkspace !== undefined && onChangeWorkDir !== undefined && (
        <WorkspacePicker
          open={workspaceOpen}
          currentPath={workDir}
          externalError={workspaceError}
          onClose={() => {
            setWorkspaceOpen(false);
            setWorkspaceError("");
          }}
          browse={browseWorkspace}
          onChoose={onChangeWorkDir}
        />
      )}
    </main>
  );
}

/** Subscribes a component to the store's immutable snapshot. */
function useSync(
  store: ConversationStore,
): ReturnType<ConversationStore["getState"]> {
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
}

/** Resolves a dsh slot label (string or localization thunk). */
function viewLabel(label: string | (() => string) | undefined): string {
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

/** The workspace label: the directory's basename, or the raw path. */
function workspaceLabel(cwd: string): string {
  const base = workspaceTitleOf(cwd);
  return base !== "" ? base : cwd;
}

/** The running status row: the blue "deep diving" line with the whale. */
function RunningStatus(): React.ReactNode {
  return (
    <div className={chatCss.running} data-chat-running>
      <span className={chatCss.runningDivider} aria-hidden="true" />
      <span className={chatCss.runningContent}>
        <span className={chatCss.runningIcon} aria-hidden="true">
          <svg
            className={chatCss.runningWhaleStill}
            width="100%"
            height="100%"
            viewBox="0 0 16 16"
            fill="none"
          >
            <path
              d="M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65C8.45 8.94 8.88 8.43 9.6 8.43C11.285 8.43 12.106 8.281 12.685 8.104C13.71 7.791 14.585 6.768 15.055 5.945C15.137 5.803 14.99 5.641 14.829 5.671C13.829 5.86 12.828 5.376 11.827 4.978C10.659 4.514 9.491 4.707 8.935 4.876C8.805 4.915 8.658 4.819 8.636 4.686C8.468 3.643 7.405 2.615 5.498 2.238C4.54 2.048 3.748 1.574 3.347 1.202C3.252 1.113 3.088 1.125 3.03 1.242C2.628 2.059 2.168 3.82 5.248 6.115C5.82 6.494 6.31 6.785 6.574 7.637C6.72 8.104 6.157 9.168 6.061 9.368C5.157 11.27 5.089 12.19 4.926 13.742"
              stroke="currentColor"
              strokeWidth={1}
            />
          </svg>
        </span>
        <TextShimmer active className={chatCss.runningText}>
          Working…
        </TextShimmer>
      </span>
    </div>
  );
}

/** The queued-prompt dock above the composer card. */
function QueueDock(props: { items: readonly string[] }): React.ReactNode {
  return (
    <div className={queueCss.dock}>
      <div className={queueCss.panel}>
        <div className={queueCss.header}>
          <span className={queueCss.lead}>Queued</span>
          <span className={queueCss.count}>{props.items.length}</span>
        </div>
        <div className={queueCss.list}>
          {props.items.map((item, index) => (
            <div className={queueCss.row} key={`${String(index)}-${item}`}>
              {item}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Renders one transcript row in dsh's own chrome. */
function Row({
  row,
  workDir,
  runtime,
  toolViews,
}: {
  row: TranscriptRow;
  workDir: string;
  runtime?: DshPluginRuntime;
  toolViews: DshSlotEntry[];
}): React.ReactNode {
  switch (row.kind) {
    case "user_text":
      return (
        <div className={messageCss.userRow}>
          <div className={messageCss.userStack}>
            <div className={messageCss.bubble}>{row.text}</div>
          </div>
        </div>
      );
    case "assistant_text":
      return (
        <div className={assistantCss.root}>
          <div className={assistantCss.body}>
            <MarkdownText
              text={row.text}
              streaming={row.streaming}
              labels={MARKDOWN_LABELS}
            />
          </div>
        </div>
      );
    case "reasoning":
      return <ReasoningRow row={row} />;
    case "tool_call":
    case "tool_result":
      return (
        <ToolRow
          row={row}
          workDir={workDir}
          runtime={runtime}
          toolViews={toolViews}
        />
      );
    case "plan":
      return (
        <div className={assistantCss.root}>
          <div className={assistantCss.body}>
            <MarkdownText text={row.text} labels={MARKDOWN_LABELS} />
          </div>
        </div>
      );
    case "retry":
      return (
        <details className={messageCss.retryRow}>
          <summary className={messageCss.retrySummary}>
            <span className={messageCss.retryText} role="status">
              <TextShimmer>
                retrying attempt {String(row.detail?.["attempt"] ?? 1)}
                {row.detail?.["maxAttempts"] === undefined
                  ? ""
                  : `/${String(row.detail["maxAttempts"])}`}
              </TextShimmer>
            </span>
          </summary>
          <div className={messageCss.retryDetails}>
            <div>
              <span className={messageCss.retryDetailLabel}>Reason </span>
              {row.text}
            </div>
          </div>
        </details>
      );
    case "compaction":
      return (
        <div className={messageCss.compactionRow}>
          <button type="button" className={messageCss.compactionButton}>
            <span className={messageCss.compactionLeading}>
              <IconCompactOutlineRegular size={14} />
            </span>
            <span className={messageCss.compactionTitle}>
              {row.failed ? "Compaction failed" : "Context compacted"}
            </span>
            <span className={messageCss.compactionSep} aria-hidden="true" />
            <span className={messageCss.compactionSummary}>
              {row.text || "the conversation was summarized"}
            </span>
          </button>
        </div>
      );
    case "context_pressure": {
      const budget = row.detail?.["type"] === "budget";
      const used = Number(row.detail?.["used"] ?? 0);
      const window = Number(row.detail?.["window"] ?? 0);
      return (
        <div className={messageCss.turnErrorRow} role="status">
          <StateDot state="warning" className={messageCss.turnErrorDot} />
          <div className={messageCss.turnErrorCopy}>
            <span className={messageCss.maxTokensTitle}>
              {budget ? "Budget pressure" : "Context pressure"}
            </span>
            <span className={messageCss.turnErrorMessage}>
              {row.text !== "" && !budget
                ? row.text
                : budget
                  ? `${row.text === "" ? "iteration budget is running low" : row.text}${
                      row.detail?.["percent"] === undefined
                        ? ""
                        : ` (${Math.round(Number(row.detail["percent"]))}%)`
                    }`
                  : `${used} / ${window} tokens`}
            </span>
          </div>
        </div>
      );
    }
    case "usage":
      return (
        <div className={chatCss.hint}>
          tokens in {String(row.detail?.["input"] ?? 0)} · out{" "}
          {String(row.detail?.["output"] ?? 0)}
        </div>
      );
    case "terminal":
      return (
        <div className={chatCss.hint}>
          {row.failed ? `run ${row.text}` : "run finished"}
        </div>
      );
    case "approval_request":
    case "question_request":
      return (
        <div className={messageCss.contextRow}>
          <StateDot
            state={row.detail?.["resolved"] === true ? "done" : "warning"}
          />
          <span>
            {row.kind === "approval_request" ? "approval" : "question"}:{" "}
            {row.text}
          </span>
        </div>
      );
    default:
      return null;
  }
}

/** One assistant reasoning block as a collapsed disclosure (dsh ReasoningRow). */
function ReasoningRow({ row }: { row: TranscriptRow }): React.ReactNode {
  const [open, setOpen] = useState(false);
  const summary = firstLine(row.text).replaceAll("**", "");
  const leading = <IconThinkOutlineRegular size={14} />;
  return (
    <div
      className={reasoningCss.root}
      data-variant="think"
      data-state={row.streaming ? "running" : "ok"}
      data-expanded={open || undefined}
      data-preview={!open && summary !== "" ? "" : undefined}
    >
      <DisclosureRow
        icon={leading}
        title="Reasoning"
        running={row.streaming}
        open={open}
        expandable
        onToggle={() => setOpen((value) => !value)}
        rowClassName={reasoningCss.row}
        leadingClassName={reasoningCss.leading}
        titleClassName={reasoningCss.title}
        collapsedContent={
          <>
            <span className={reasoningCss.separator} aria-hidden="true" />
            <span
              className={reasoningCss.summary}
              data-streaming={row.streaming || undefined}
            >
              <span className={reasoningCss.summaryText}>
                <TextShimmer>{summary}</TextShimmer>
              </span>
            </span>
          </>
        }
      >
        <div className={reasoningCss.thinkBody}>
          <MarkdownText text={row.text} labels={MARKDOWN_LABELS} />
        </div>
      </DisclosureRow>
    </div>
  );
}

/** One tool call row with a structured card or the generic IN/OUT fallback. */
function ToolRow({
  row,
  workDir,
  runtime,
  toolViews,
}: {
  row: TranscriptRow;
  workDir: string;
  runtime?: DshPluginRuntime;
  toolViews: DshSlotEntry[];
}): React.ReactNode {
  const [open, setOpen] = useState(false);
  const toolName = row.toolName ?? "";
  const pluginView =
    toolName !== "" && toolViews.some((entry) => entry.key === toolName);
  if (pluginView) {
    return (
      <DshSlot
        runtime={runtime}
        name="tool.call.toolview"
        slotKey={toolName}
        ownerProps={{
          callId: row.id,
          toolName,
          phase: row.streaming ? "running" : "result",
          block: {
            callId: row.id,
            name: toolName,
            args: row.toolArgs,
            argsRaw: JSON.stringify(row.toolArgs ?? {}),
            result: row.text,
            isError: row.failed,
            diff: row.detail?.["diff"],
            images: row.detail?.["images"],
          },
          cwd: workDir,
          row,
        }}
      />
    );
  }
  const state = row.streaming ? "running" : row.failed ? "error" : "ok";
  const summary = toolSummary(row);
  const args =
    row.toolArgs === undefined ? "" : JSON.stringify(row.toolArgs, null, 2);
  const card = renderToolCard(row);
  return (
    <div className={toolCss.root} data-variant="call" data-tool={toolName}>
      <DisclosureRow
        icon={
          <StateDot
            state={row.streaming ? "ongoing" : row.failed ? "error" : "done"}
          />
        }
        title={toolName || "tool"}
        running={row.streaming}
        open={open}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setOpen((value) => !value)}
        rowClassName={toolCss.row}
        leadingClassName={toolCss.leading}
        titleClassName={toolCss.title}
        collapsedContent={
          summary === "" ? undefined : (
            <>
              <span className={toolCss.sep} aria-hidden="true" />
              <span
                className={`${toolCss.summary} ${
                  state === "error" ? toolCss.errorSummary : ""
                }`}
              >
                <TextShimmer>{summary}</TextShimmer>
              </span>
            </>
          )
        }
      >
        {open && (
          <div className={toolCss.bodyWrap}>
            {toolImages(row).length > 0 && (
              <div className="tool-images">
                {toolImages(row).map((image, index) => (
                  <ImagePreview
                    key={`${row.id}-image-${String(index)}`}
                    src={`data:${image.mimeType};base64,${image.data}`}
                    alt={`Tool image ${String(index + 1)}`}
                    loadingLabel="Loading image…"
                    failedLabel="Image failed to load"
                  />
                ))}
              </div>
            )}
            {card !== null ? (
              card
            ) : (
              <div className={toolCss.ioCard}>
                {args !== "" && (
                  <div className={toolCss.ioSection}>
                    <span className={toolCss.ioLabel}>IN</span>
                    <span className={toolCss.ioText}>{args}</span>
                  </div>
                )}
                {args !== "" && row.text !== "" && (
                  <span className={toolCss.ioDivider} aria-hidden="true" />
                )}
                {row.text !== "" && (
                  <div className={toolCss.ioSection}>
                    <span className={toolCss.ioLabel}>OUT</span>
                    <span
                      className={toolCss.ioText}
                      data-error={row.failed || undefined}
                    >
                      {row.text}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </DisclosureRow>
    </div>
  );
}

/** Renders one structured tool card when the tool output supports it. */
function renderToolCard(row: TranscriptRow): React.ReactNode | null {
  const tool = (row.toolName ?? "").toLowerCase();
  if (tool === "bash") {
    const card = bashCard(row);
    if (card !== undefined) {
      return (
        <TerminalBlock
          command={card.command}
          cwd={card.cwd === "" ? undefined : card.cwd}
          output={card.output}
          exitCode={card.exitCode}
          running={card.running}
          background={card.background}
          runStateDot={false}
          labels={TERMINAL_LABELS}
        />
      );
    }
  }
  if (tool === "read") {
    const card = readCard(row);
    if (card !== undefined) {
      return (
        <ReadBlock
          label={card.label}
          lines={card.lines}
          totalLines={card.totalLines}
          lang={card.lang}
          labels={READ_LABELS}
        />
      );
    }
  }
  if (tool === "grep" || tool === "find") {
    const card = searchCard(row);
    if (card !== undefined) {
      return (
        <SearchBlock
          {...(card.kind === "matches"
            ? { kind: "matches" as const, files: card.files }
            : { kind: "paths" as const, paths: card.paths })}
          truncated={card.truncated}
          total={card.total}
          labels={SEARCH_LABELS}
        />
      );
    }
  }
  const web = webCard(row);
  if (web !== undefined) {
    if (web.kind === "search") {
      return (
        <WebBlock
          kind="search"
          {...(web.answer === undefined ? {} : { answer: web.answer })}
          sources={web.sources}
          truncated={web.truncated}
          labels={WEB_LABELS}
        />
      );
    }
    return (
      <div>
        <WebBlock
          kind="fetch"
          url={web.url}
          statusCode={web.statusCode}
          truncated={web.truncated}
          labels={WEB_LABELS}
        />
        {web.bodyMarkdown !== "" && (
          <div className="web-fetch-body">
            <MarkdownText text={web.bodyMarkdown} labels={MARKDOWN_LABELS} />
          </div>
        )}
      </div>
    );
  }
  const diff = diffCard(row);
  if (diff !== undefined) {
    return <DiffBlock diffs={diff.diffs} labels={DIFF_LABELS} />;
  }
  return null;
}

/** The first line of an arbitrary text. */
function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

/**
 * The parked decision card (dsh ApprovalPanel for an approval, the question card
 * otherwise), rendered in the composer seat exactly where dsh parks a takeover.
 */
function DecisionCard(props: {
  decision: PendingDecision;
  onApproval: (requestId: string, approved: boolean) => void;
  onQuestion: (requestId: string, answer: string) => void;
}): React.ReactNode {
  const { decision } = props;
  const [answer, setAnswer] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setAnswer("");
  }, [decision.requestId]);
  useEffect(() => {
    if (decision.expiresAt === undefined) return;
    const deadline = Date.parse(decision.expiresAt);
    if (Number.isNaN(deadline)) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [decision.expiresAt, decision.requestId]);
  const deadlineText = deadlineLabel(decision.expiresAt, now);
  if (decision.kind === "approval") {
    return (
      <div className={approvalCss.root}>
        <div className={approvalCss.card}>
          <div className={approvalCss.strip}>
            <StateDot state="warning" />
            Waiting for approval
            {deadlineText === "" ? "" : ` · ${deadlineText}`}
          </div>
          <div
            className={approvalCss.body}
            data-approval-scroll=""
            tabIndex={0}
          >
            <div className={approvalCss.headline}>
              {decision.toolName ?? "tool"}
            </div>
            {decision.toolArgs !== undefined && (
              <div className={approvalCss.command}>
                {JSON.stringify(decision.toolArgs)}
              </div>
            )}
          </div>
          <div className={approvalCss.actionRow}>
            <Button
              variant="outline"
              className={approvalCss.reject}
              onClick={() => props.onApproval(decision.requestId, false)}
            >
              Reject
            </Button>
            <Button
              variant="primary"
              onClick={() => props.onApproval(decision.requestId, true)}
            >
              Allow once
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={approvalCss.root}>
      <div className={askCss.card}>
        <div className={askCss.item}>
          <p className={askCss.question}>{decision.question ?? ""}</p>
          {decision.context !== undefined && decision.context !== "" && (
            <p className={askCss.answer}>{decision.context}</p>
          )}
          {deadlineText !== "" && (
            <p className={askCss.answer}>{deadlineText}</p>
          )}
        </div>
        {decision.options !== undefined && decision.options.length > 0 && (
          <div className={approvalCss.actionRow}>
            {decision.options.map((option) => (
              <Button
                key={option}
                variant="outline"
                onClick={() => props.onQuestion(decision.requestId, option)}
              >
                {option}
              </Button>
            ))}
          </div>
        )}
        <form
          className={askCss.item}
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = answer.trim();
            if (trimmed === "") return;
            props.onQuestion(decision.requestId, trimmed);
            setAnswer("");
          }}
        >
          <input
            className={heroCss.modalInput}
            aria-label="Answer"
            placeholder="Type an answer…"
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
          />
        </form>
      </div>
    </div>
  );
}

/** Formats the Runtime-owned deadline as a short countdown. */
function deadlineLabel(expiresAt: string | undefined, now: number): string {
  if (expiresAt === undefined) return "";
  const deadline = Date.parse(expiresAt);
  if (Number.isNaN(deadline)) return "";
  const remaining = deadline - now;
  if (remaining <= 0) return "expired";
  const seconds = Math.ceil(remaining / 1000);
  if (seconds < 60) return `${String(seconds)}s left`;
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}m ${String(seconds % 60)}s left`;
}

/**
 * The credential prompt for an authenticated Core.
 *
 * The page never stores the password: it is handed to the transport and kept in
 * memory for the tab's lifetime only.
 */
function PasswordPrompt(props: {
  onSignIn: (password: string) => void;
}): React.ReactNode {
  const [value, setValue] = useState("");
  return (
    <div className={heroCss.root}>
      <div className={heroCss.stack}>
        <div className={heroCss.headline}>
          <span className={heroCss.titleGroup}>Connect to Core</span>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            props.onSignIn(value);
            setValue("");
          }}
        >
          <input
            className={heroCss.modalInput}
            type="password"
            aria-label="Core password"
            placeholder="Core password…"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <div className={heroCss.modalAction}>
            <Button
              variant="primary"
              type="submit"
              disabled={value.trim() === ""}
            >
              Connect
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
