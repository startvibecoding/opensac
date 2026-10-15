// The conversation screen: transcript, composer, and the interception dialogs.
//
// Rows come from the store's folded transcript, so a replayed history and a live
// stream render identically. The screen owns presentation only: no Core calls,
// no event classification, no mutable state of its own beyond which row is
// expanded and what the composer holds.
//
// Assistant text and plans are rendered as real markdown by the vendored
// renderer (W2 follow-up): the same parser streams incrementally while the row
// grows and settles into the full document afterwards, so a live row and a
// replayed one converge on the same elements. Tool output stays preformatted:
// the transcript carries it as text, and inferring structure from tool output is
// the Runtime's job, not the screen's.
//
// W3 adds the interception half: a run parks on an approval or a question, and
// the dialog the user answers is rendered from the store's pending-decision set
// — the same set a reload restores from the Core's decision projection.

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { CommandText } from "../vendored/primitives/CommandText.tsx";
import { DisclosureRow } from "../vendored/primitives/DisclosureRow.tsx";
import { MarkdownText } from "../vendored/primitives/markdown/MarkdownText.tsx";
import { Pill } from "../vendored/primitives/Pill.tsx";
import { StateDot } from "../vendored/primitives/StateDot.tsx";
import { Tag } from "../vendored/primitives/Tag.tsx";
import { TextShimmer } from "../vendored/primitives/TextShimmer.tsx";
import { Button } from "../vendored/primitives/Button.tsx";
import { Input } from "../vendored/primitives/Input.tsx";
import { Modal } from "../vendored/primitives/Modal.tsx";
import type { ConversationStore } from "./store.ts";
import type { PendingDecision, TranscriptRow } from "./transcript.ts";

/**
 * The markdown chrome the renderer bakes into its elements.
 *
 * One reference-stable object: the streaming renderer caches frozen blocks
 * against this identity, so a fresh object per render would throw the cache
 * away mid-message.
 */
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

/** Renders one conversation: transcript, queue, and composer. */
export function ConversationScreen({
  store,
  workDir,
}: ConversationScreenProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const scroller = useRef<HTMLDivElement>(null);
  // A parked decision can be put out of the way (the transcript behind it is
  // still worth reading), but never dropped: the run is waiting on it, so the
  // banner re-opens the same dialog.
  const [dismissed, setDismissed] = useState("");
  const pending = state.decisions[0];
  const hidden = pending !== undefined && dismissed === pending.requestId;
  useEffect(() => {
    if (pending === undefined || dismissed === "") return;
    if (dismissed !== pending.requestId) setDismissed("");
  }, [pending?.requestId, dismissed]);

  // Open the session once, then follow the transcript to the bottom.
  useEffect(() => {
    void store.open();
  }, [store]);
  useEffect(() => {
    const node = scroller.current;
    if (node === null) return;
    node.scrollTop = node.scrollHeight;
  }, [state.transcript.rows.length, state.transcript.sequence]);

  const status = useMemo(() => statusOf(state.phase), [state.phase]);

  return (
    <main className="conversation">
      <header className="conversation-header">
        <h1>OpenSAC</h1>
        <Tag tone="quiet">{workDir}</Tag>
        <Pill active={state.phase === "running"}>
          {state.phase === "running" ? "running" : state.phase}
        </Pill>
      </header>

      <div className="conversation-transcript" ref={scroller}>
        {state.transcript.rows.length === 0 && (
          <p className="conversation-empty">
            Send a prompt to start the conversation.
          </p>
        )}
        {state.transcript.rows.map((row) => (
          <Row key={row.id} row={row} />
        ))}
        {state.error !== "" && (
          <p className="conversation-error" role="alert">
            {state.error}
          </p>
        )}
      </div>

      {state.queue.length > 0 && (
        <section className="conversation-queue">
          <h2>Queued</h2>
          <ol>
            {state.queue.map((item, index) => (
              <li key={`${index}-${item}`}>{item}</li>
            ))}
          </ol>
        </section>
      )}

      <DecisionDialog
        decision={hidden ? undefined : pending}
        onDismiss={() => setDismissed(pending?.requestId ?? "")}
        onApproval={(requestId, approved) =>
          void store.answerApproval(requestId, approved)
        }
        onQuestion={(requestId, answer) =>
          void store.answerQuestion(requestId, answer)
        }
      />

      {hidden && pending !== undefined && (
        <section className="conversation-waiting">
          <StateDot state="warning" />
          <span>
            the run is waiting for your{" "}
            {pending.kind === "approval" ? "approval" : "answer"}
          </span>
          <Button
            variant="outline"
            type="button"
            onClick={() => setDismissed("")}
          >
            Review
          </Button>
        </section>
      )}

      {state.needsPassword ? (
        <PasswordPrompt onSignIn={(password) => void store.signIn(password)} />
      ) : (
        <Composer
          draft={state.draft}
          running={state.phase === "running"}
          onDraft={(draft) => store.setDraft(draft)}
          onSend={(text) => void store.send(text)}
          onCancel={() => void store.cancel()}
        />
      )}

      <footer className="conversation-footer">
        <span>{status}</span>
      </footer>
    </main>
  );
}

/** The composer: draft, send, and cancel. */
function Composer(props: {
  draft: string;
  running: boolean;
  onDraft: (draft: string) => void;
  onSend: (text: string) => void;
  onCancel: () => void;
}): React.ReactNode {
  const [value, setValue] = useState(props.draft);
  useEffect(() => {
    setValue(props.draft);
  }, [props.draft]);
  return (
    <form
      className="conversation-composer"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSend(value);
        setValue("");
      }}
    >
      <Input
        aria-label="Prompt"
        placeholder="Send a prompt…"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          props.onDraft(event.target.value);
        }}
      />
      <Button variant="primary" type="submit" disabled={value.trim() === ""}>
        Send
      </Button>
      {props.running && (
        <Button variant="ghost" type="button" onClick={props.onCancel}>
          Cancel
        </Button>
      )}
    </form>
  );
}

/**
 * The credential prompt for an authenticated Core.
 *
 * The page never stores the password: it is handed to the transport and kept in
 * memory for the tab's lifetime only, because a browser's persisted state is
 * not a credential store (proposal §12.2). A wrong password is another 401, so
 * the prompt simply stays.
 */
function PasswordPrompt(props: {
  onSignIn: (password: string) => void;
}): React.ReactNode {
  const [value, setValue] = useState("");
  return (
    <form
      className="conversation-composer"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSignIn(value);
        setValue("");
      }}
    >
      <Input
        type="password"
        aria-label="Core password"
        placeholder="Core password…"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button variant="primary" type="submit" disabled={value.trim() === ""}>
        Connect
      </Button>
    </form>
  );
}

/** Renders one transcript row. */
function Row({ row }: { row: TranscriptRow }): React.ReactNode {
  switch (row.kind) {
    case "user_text":
      return (
        <article className="row row-user">
          <header>
            <Tag tone="solid">you</Tag>
          </header>
          <p className="row-text">{row.text}</p>
        </article>
      );
    case "assistant_text":
      return (
        <article className="row row-assistant">
          <header>
            <Tag tone="quiet">assistant</Tag>
            {row.streaming && <TextShimmer active>streaming</TextShimmer>}
          </header>
          <MarkdownText
            text={row.text}
            streaming={row.streaming}
            labels={MARKDOWN_LABELS}
          />
        </article>
      );
    case "reasoning":
      return (
        <article className="row row-reasoning">
          <DisclosureRow
            icon={<StateDot state="ongoing" />}
            title="Reasoning"
            open={false}
            expandable
            onToggle={() => {}}
            collapsedContent={<span>{row.text.slice(0, 80)}</span>}
          >
            <pre className="row-text row-pre">{row.text}</pre>
          </DisclosureRow>
        </article>
      );
    case "tool_call":
      return (
        <article className="row row-tool">
          <header>
            <StateDot
              state={row.streaming ? "ongoing" : row.failed ? "error" : "done"}
            />
            <CommandText
              text={row.toolName ?? "tool"}
              label={row.toolName ?? "tool"}
            />
            {row.failed && <Tag tone="quiet">failed</Tag>}
          </header>
          {row.toolArgs !== undefined && (
            <pre className="row-args">
              {JSON.stringify(row.toolArgs, null, 2)}
            </pre>
          )}
          {row.text !== "" && (
            <pre className="row-text row-pre">{row.text}</pre>
          )}
        </article>
      );
    case "tool_result":
      return (
        <article className="row row-tool">
          <pre className="row-text row-pre">{row.text}</pre>
        </article>
      );
    case "plan":
      return (
        <article className="row row-plan">
          <header>
            <Tag tone="quiet">plan</Tag>
          </header>
          <MarkdownText text={row.text} labels={MARKDOWN_LABELS} />
        </article>
      );
    case "approval_request":
    case "question_request":
      return (
        <article className="row row-decision">
          <header>
            <StateDot
              state={row.detail?.resolved === true ? "done" : "warning"}
            />
            <Tag tone="quiet">
              {row.kind === "approval_request" ? "approval" : "question"}
            </Tag>
            {row.detail?.resolved === true && <Tag tone="quiet">answered</Tag>}
            {row.detail?.resolved !== true &&
              typeof row.detail?.expiresAt === "string" && (
                <DecisionDeadline expiresAt={row.detail.expiresAt as string} />
              )}
          </header>
          <span>{row.text}</span>
        </article>
      );
    case "retry":
      return (
        <article className="row row-system">
          <DisclosureRow
            icon={<StateDot state="warning" />}
            title="retrying"
            open={false}
            expandable
            onToggle={() => {}}
            collapsedContent={
              <span>
                attempt {String(row.detail?.attempt ?? 1)}
                {row.text === "" ? "" : ` · ${row.text}`}
              </span>
            }
          >
            <pre className="row-text row-pre">{row.text}</pre>
          </DisclosureRow>
        </article>
      );
    case "compaction":
      return (
        <article className="row row-system">
          <DisclosureRow
            icon={<StateDot state="warning" />}
            title="context compacted"
            open={false}
            expandable
            onToggle={() => {}}
            collapsedContent={<span>the conversation was summarized</span>}
          >
            <span />
          </DisclosureRow>
        </article>
      );
    case "context_pressure":
      return (
        <article className="row row-system">
          <StateDot state="warning" />
          <span>
            context pressure: {String(row.detail?.used ?? 0)} /{" "}
            {String(row.detail?.window ?? 0)} tokens
          </span>
        </article>
      );
    case "usage":
      return (
        <article className="row row-system row-usage">
          <span>
            tokens in {String(row.detail?.input ?? 0)} · out{" "}
            {String(row.detail?.output ?? 0)}
          </span>
        </article>
      );
    case "terminal":
      return (
        <article className="row row-system row-terminal">
          <StateDot state={row.failed ? "error" : "done"} />
          <span>{row.failed ? `run ${row.text}` : "run finished"}</span>
        </article>
      );
    default:
      return null;
  }
}

/**
 * The countdown the Runtime is enforcing for one pending decision.
 *
 * The instant comes from the Core's projection (or the live request body), so
 * the front end never decides when a decision expires: it reports what the
 * Runtime already committed to. Ticking is presentation state released with the
 * component, and an absent deadline renders nothing at all.
 */
function DecisionDeadline(props: {
  expiresAt: string | undefined;
}): React.ReactNode {
  const remaining = useRemainingMs(props.expiresAt);
  if (remaining === undefined) return null;
  const seconds = Math.ceil(remaining / 1000);
  return (
    <Tag tone={seconds <= 30 ? "warning" : "quiet"}>
      {seconds <= 0 ? "expired" : `expires in ${clockOf(seconds)}`}
    </Tag>
  );
}

/** Milliseconds left on one deadline instant, re-read once per second. */
function useRemainingMs(expiresAt: string | undefined): number | undefined {
  const deadline = useMemo(() => {
    if (expiresAt === undefined || expiresAt === "") return undefined;
    const parsed = Date.parse(expiresAt);
    return isNaN(parsed) ? undefined : parsed;
  }, [expiresAt]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  if (deadline === undefined) return undefined;
  return deadline - now > 0 ? deadline - now : 0;
}

/** Renders a second count as `m:ss`, or `Ns` below a minute. */
function clockOf(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${rest < 10 ? "0" : ""}${rest}`;
}

/**
 * The interception dialog: the one decision the run is waiting on.
 *
 * The run is parked on this answer, so the dialog is modal and the answer is
 * delivered through the store — never by the screen touching the Core. Hiding
 * the dialog does not answer anything: the run stays parked and the banner
 * brings the same decision back.
 */
function DecisionDialog(props: {
  decision: PendingDecision | undefined;
  onDismiss: () => void;
  onApproval: (requestId: string, approved: boolean) => void;
  onQuestion: (requestId: string, answer: string) => void;
}): React.ReactNode {
  const { decision } = props;
  const [answer, setAnswer] = useState("");
  useEffect(() => {
    setAnswer("");
  }, [decision?.requestId]);
  if (decision === undefined) return null;
  return (
    <Modal
      open
      closeLabel="Hide"
      onClose={props.onDismiss}
      title={decision.kind === "approval" ? "Approval required" : "Question"}
    >
      {decision.kind === "approval" ? (
        <section className="decision-panel">
          <header className="decision-header">
            <StateDot state="warning" />
            <CommandText
              text={decision.toolName ?? "tool"}
              label={decision.toolName ?? "tool"}
            />
            <Tag tone="quiet">wants to run</Tag>
            <DecisionDeadline expiresAt={decision.expiresAt} />
          </header>
          {decision.toolArgs !== undefined && (
            <pre className="row-args">
              {JSON.stringify(decision.toolArgs, null, 2)}
            </pre>
          )}
          <p className="decision-note">
            The run is paused until this call is allowed or rejected.
          </p>
          <div className="decision-actions">
            <Button
              variant="primary"
              type="button"
              onClick={() => props.onApproval(decision.requestId, true)}
            >
              Allow
            </Button>
            <Button
              variant="outline"
              type="button"
              onClick={() => props.onApproval(decision.requestId, false)}
            >
              Reject
            </Button>
          </div>
        </section>
      ) : (
        <section className="decision-panel">
          <p className="decision-question">{decision.question ?? ""}</p>
          <DecisionDeadline expiresAt={decision.expiresAt} />
          {decision.context !== undefined && decision.context !== "" && (
            <p className="decision-note">{decision.context}</p>
          )}
          {decision.options !== undefined && decision.options.length > 0 && (
            <div className="decision-actions">
              {decision.options.map((option) => (
                <Button
                  key={option}
                  variant="outline"
                  type="button"
                  onClick={() => props.onQuestion(decision.requestId, option)}
                >
                  {option}
                </Button>
              ))}
            </div>
          )}
          <form
            className="decision-answer"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = answer.trim();
              if (trimmed === "") return;
              props.onQuestion(decision.requestId, trimmed);
              setAnswer("");
            }}
          >
            <Input
              aria-label="Answer"
              placeholder="Type an answer…"
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
            />
            <Button
              variant="primary"
              type="submit"
              disabled={answer.trim() === ""}
            >
              Answer
            </Button>
          </form>
        </section>
      )}
    </Modal>
  );
}

/** A short human-readable status line. */
function statusOf(phase: string): string {
  switch (phase) {
    case "running":
      return "streaming canonical events";
    case "finished":
      return "run finished";
    default:
      return "idle";
  }
}
