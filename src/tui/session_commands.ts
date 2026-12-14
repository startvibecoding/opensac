// Session listing/deletion projection for the TUI command layer.
//
// The listing itself is Core-owned (`TUIService.listPersistedSessions`); this
// module only formats the shared rows for the transcript, so it never opens a
// database or builds SQL.

import type { Translator } from "./i18n.ts";
import { type TUISessionListEntry } from "./service.ts";

/** Localized compact badge for one canonical session execution state. */
export function sessionExecutionBadge(
  state: string | undefined,
  tr?: Translator,
): string {
  if (state === undefined || state === "") return "";
  if (tr === undefined) return state;
  switch (state) {
    case "local":
      return tr.text("sessions.state_running");
    case "external":
      return tr.text("sessions.state_external");
    case "orphaned":
      return tr.text("sessions.state_orphaned");
    case "detached_remote":
      return tr.text("sessions.state_detached");
    case "reserved":
      return tr.text("sessions.state_reserved");
    case "recovery_failed":
      return tr.text("sessions.state_recovery_failed");
    default:
      return "";
  }
}

/** One status line explaining a non-idle cross-process execution state. */
export function sessionExecutionNotice(
  execution: TUISessionListEntry["execution"],
  tr: Translator,
): string {
  if (execution === undefined) return "";
  switch (execution.state) {
    case "external": {
      const detail =
        execution.ownerPid > 0 ? ` (PID ${execution.ownerPid})` : "";
      return tr.text("sessions.owned_elsewhere", detail);
    }
    case "orphaned":
      return tr.text("sessions.orphaned_run");
    case "detached_remote":
      return tr.text("sessions.detached_run");
    case "reserved":
      return tr.text("sessions.reserved");
    case "recovery_failed":
      return tr.text("sessions.recovery_failed");
    default:
      return "";
  }
}

/** Formats one session row for the transcript. */
export function formatSessionEntry(
  detail: TUISessionListEntry,
  current: boolean,
  tr?: Translator,
): string {
  const marker = current ? "*" : " ";
  const when = detail.modTime.toISOString();
  const title = (detail.title ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  const preview = detail.preview.trim().replace(/\s+/g, " ").slice(0, 60);
  const label = title !== "" ? title : preview;
  const badge = sessionExecutionBadge(detail.execution?.state, tr);
  return `  [${marker}] ${detail.sessionId} (${detail.messageCount}) ${when}${
    badge === "" ? "" : `  ${badge}`
  }${label === "" ? "" : ` — ${label}`}`;
}

/** Presents the session list; the caller appends the active-session marker. */
export function renderSessionList(
  details: TUISessionListEntry[],
  currentID: string,
  title: (count: number) => string,
  empty: string,
  tr?: Translator,
): string {
  if (details.length === 0) return empty;
  const lines = [title(details.length)];
  for (const detail of details) {
    lines.push(formatSessionEntry(detail, detail.sessionId === currentID, tr));
  }
  return lines.join("\n");
}
