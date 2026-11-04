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
import { FishLogo } from "../../vendored/primitives/FishLogo.tsx";
import { StateDot } from "../../vendored/primitives/StateDot.tsx";
import { TextShimmer } from "../../vendored/primitives/TextShimmer.tsx";
import { MarkdownText } from "../../vendored/primitives/markdown/MarkdownText.tsx";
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
import type { ConversationStore } from "../store.ts";
import type { PendingDecision, TranscriptRow } from "../transcript.ts";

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

/** Props for the conversation screen. */
export interface ConversationScreenProps {
  store: ConversationStore;
  /** The work directory the session was opened for. */
  workDir: string;
}

/** Renders one conversation in dsh's skeleton. */
export function ConversationScreen({
  store,
  workDir,
}: ConversationScreenProps): React.ReactNode {
  const state = useSync(store);
  const scroller = useRef<HTMLDivElement>(null);
  const pending = state.decisions[0];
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
    <main className={convCss.root} data-phase={hero ? "hero" : "active"}>
      <header
        className={`${convCss.header} ${hero ? convCss.headerBlank : ""}`}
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
            <div className={convCss.headerActions} />
          </div>
          <div className={convCss.headerUtilities}>
            <span className={convCss.crumb}>{workspaceLabel(workDir)}</span>
          </div>
          <div
            className={convCss.headerCorner}
            data-conversation-header-corner=""
          />
        </div>
      </header>

      <div className={convCss.body} data-conversation-content="">
        <div className={convCss.scrollBody} data-conversation-scroll="">
          <div className={convCss.viewArea}>
            <div className={chatCss.frame}>
              <div className={chatCss.root}>
                <div className={chatCss.scroll} ref={scroller}>
                  <div className={chatCss.column}>
                    {state.transcript.rows.map((row) => (
                      <div className={chatCss.flowItem} key={row.id}>
                        <Row row={row} />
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
                      <span className={heroCss.fishHitbox}>
                        <FishLogo size={34} className={heroCss.fish} />
                      </span>
                      <span className={heroCss.titleGroup}>OpenSAC</span>
                    </div>
                  </div>
                </div>
              )}
              {hero && (
                <div className={convCss.heroWorkspaceRow}>
                  <button type="button" className={heroCss.workspace} disabled>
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
function Row({ row }: { row: TranscriptRow }): React.ReactNode {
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
      return <ToolRow row={row} />;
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
              Context compacted
            </span>
            <span className={messageCss.compactionSep} aria-hidden="true" />
            <span className={messageCss.compactionSummary}>
              the conversation was summarized
            </span>
          </button>
        </div>
      );
    case "context_pressure":
      return (
        <div className={messageCss.turnErrorRow} role="status">
          <StateDot state="warning" className={messageCss.turnErrorDot} />
          <div className={messageCss.turnErrorCopy}>
            <span className={messageCss.maxTokensTitle}>Context pressure</span>
            <span className={messageCss.turnErrorMessage}>
              {String(row.detail?.["used"] ?? 0)} /{" "}
              {String(row.detail?.["window"] ?? 0)} tokens
            </span>
          </div>
        </div>
      );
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

/** One tool call row with its expanded IN/OUT card (dsh ToolRow). */
function ToolRow({ row }: { row: TranscriptRow }): React.ReactNode {
  const [open, setOpen] = useState(false);
  const state = row.streaming ? "running" : row.failed ? "error" : "ok";
  const summary = toolSummary(row);
  const args =
    row.toolArgs === undefined ? "" : JSON.stringify(row.toolArgs, null, 2);
  return (
    <div className={toolCss.root} data-variant="call" data-tool={row.toolName}>
      <DisclosureRow
        icon={
          <StateDot
            state={row.streaming ? "ongoing" : row.failed ? "error" : "done"}
          />
        }
        title={row.toolName ?? "tool"}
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
          </div>
        )}
      </DisclosureRow>
    </div>
  );
}

/** The one-line tool summary shown while collapsed. */
function toolSummary(row: TranscriptRow): string {
  if (row.text !== "") return firstLine(row.text);
  if (row.toolArgs !== undefined) {
    const value = Object.values(row.toolArgs)[0];
    if (typeof value === "string") return firstLine(value);
  }
  return "";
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
  useEffect(() => {
    setAnswer("");
  }, [decision.requestId]);
  if (decision.kind === "approval") {
    return (
      <div className={approvalCss.root}>
        <div className={approvalCss.card}>
          <div className={approvalCss.strip}>
            <StateDot state="warning" />
            Waiting for approval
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
          <span className={heroCss.fishHitbox}>
            <FishLogo size={34} className={heroCss.fish} />
          </span>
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
