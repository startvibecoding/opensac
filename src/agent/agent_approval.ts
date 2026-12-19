// (decision logic).
//
// The Go file defines these as methods on *Agent, reading a.config.Mode,
// a.config.Allow, and a.config.Settings. The Agent struct is not ported yet, so
// the pure decision logic is exposed as functions over a minimal config view.
// The pending-decision coordination (RequestToolApproval/RequestQuestion and
// their handlers) stays with the Agent until it lands.

import { matchBashCommand } from "../config/allow.ts";
import { type AllowConfig } from "../config/allow.ts";
import { type Settings } from "../config/settings.ts";
import { type Message } from "../provider/types.ts";

/** The subset of Agent config the approval decision depends on. */
export interface ApprovalConfig {
  /** Current execution mode: "agent", "yolo", "os", or legacy read-only "plan". */
  mode: string;
  /** Auto-approval rules (allow.json): autoEdit, editPaths, bash rules. */
  allow?: AllowConfig;
  /** Global settings carrying the approval whitelist/blacklist. */
  settings?: Settings;
}

/** The step-wise result of evaluating one bash command against the sandbox. */
export interface BashDecision {
  blockReason?: string;
  required?: boolean;
  decided?: boolean;
  gitAccess?: boolean;
}

/**
 * Reports whether a tool call needs user approval based on the current mode.
 * When a step-wise bash decision is supplied it is authoritative for Agent
 * mode; otherwise the legacy allow/whitelist compatibility path applies.
 */
export function needsApproval(
  cfg: ApprovalConfig,
  toolName: string,
  args: Record<string, unknown>,
  decision?: BashDecision,
): boolean {
  if (
    (toolName === "write" || toolName === "edit" || toolName === "insert") &&
    cfg.mode === "agent"
  ) {
    return cfg.settings?.approval?.confirmBeforeWrite === true;
  }
  if (toolName !== "bash") {
    return false;
  }
  if (isBashBlacklisted(cfg, args)) {
    return true;
  }
  switch (cfg.mode) {
    case "plan":
      // Plan mode: no tools should be executed (read-only tools don't need
      // approval).
      return false;
    case "agent":
      if (decision?.decided === true) return decision.required === true;
      // Agent mode: project allow rules and settings whitelists can skip
      // approval.
      if (isBashProjectAllowed(cfg, args)) {
        return false;
      }
      return !isBashWhitelisted(cfg, args);
    case "yolo":
    case "os":
      // YOLO and OS modes: allow bash unless explicitly blacklisted above.
      return false;
    default:
      return false;
  }
}

function isBashProjectAllowed(
  cfg: ApprovalConfig,
  args: Record<string, unknown>,
): boolean {
  if (cfg.allow === undefined) return false;
  const arg = bashCommandArg(args);
  if (arg === undefined) return false;
  return matchBashCommand(cfg.allow, arg);
}

function isBashWhitelisted(
  cfg: ApprovalConfig,
  args: Record<string, unknown>,
): boolean {
  if (cfg.settings === undefined) return false;
  const command = bashCommandArg(args);
  if (command === undefined) return false;
  for (const prefix of cfg.settings.approval?.bashWhitelist ?? []) {
    if (command.startsWith(prefix)) return true;
  }
  return false;
}

function isBashBlacklisted(
  cfg: ApprovalConfig,
  args: Record<string, unknown>,
): boolean {
  if (cfg.settings === undefined) return false;
  const command = bashCommandArg(args);
  if (command === undefined) return false;
  for (const prefix of cfg.settings.approval?.bashBlacklist ?? []) {
    if (command.startsWith(prefix)) return true;
  }
  return false;
}

/** Extracts a non-empty, trimmed bash command from the "command"/"cmd" args. */
export function bashCommandArg(
  args: Record<string, unknown>,
): string | undefined {
  for (const key of ["command", "cmd"]) {
    const raw = args[key];
    if (typeof raw !== "string") continue;
    const command = raw.trim();
    if (command !== "") return command;
  }
  return undefined;
}

// --- AI approval review material -------------------------------------------

/** Bounded, sanitized material given to the independent approval reviewer. */
export interface ApprovalReviewRequest {
  tool: string;
  operation: string;
  workDir?: string;
  sandbox?: string;
  intent: string;
  async?: boolean;
  grant?: string;
}

/** Durable audit metadata for one AI approval decision. */
export interface ApprovalReviewAudit {
  toolCallId?: string;
  operation?: string;
  durationMs: number;
  reviewer: string;
  model: string;
  verdict: string;
  reasonCode: string;
  scope: string;
  inputTokens: number;
  outputTokens: number;
}

/** The reviewer's single action verdict. */
export interface ApprovalReview {
  verdict: string;
  reasonCode: string;
  summary: string;
  audit?: ApprovalReviewAudit;
}

const sensitiveReviewText =
  /password|passwd|secret|bearer|token|api[_ -]?key|credential|密码|密钥|口令|[A-Za-z0-9_-]{24,}/i;
const reviewSecretText =
  /\b(?:(?:password|passwd|secret|bearer|token|api[_ -]?key|credential|authorization|cookie)\s*[:=]\s*\S+|(?:basic|bearer)\s+\S+|https?:\/\/[^/\s@]+@)/gi;

/** Truncates review text to a rune limit while trimming whitespace. */
export function truncateReviewText(text: string, limit: number): string {
  const chars = Array.from(text.trim());
  if (limit > 0 && chars.length > limit) {
    return chars.slice(0, limit).join("").trim();
  }
  return chars.join("").trim();
}

/** Redacts secrets and truncates material sent to the reviewer. */
export function sanitizeReviewText(text: string, limit: number): string {
  let sanitized = text.trim().replace(reviewSecretText, "[redacted]");
  sanitized = sanitized.replace(sensitiveReviewText, "[redacted]");
  return truncateReviewText(sanitized, limit);
}

/** Accepts only complete, non-secret review operations within the limit. */
export function sanitizeReviewOperation(text: string, limit: number): string {
  if (text.trim() === "" || text.includes("\uFFFD")) return "";
  if (Array.from(text).length > limit) return "";
  if (reviewSecretText.test(text)) {
    reviewSecretText.lastIndex = 0;
    return "";
  }
  reviewSecretText.lastIndex = 0;
  return text;
}

/** Extracts the bounded operation for one approval-reviewable tool call. */
export function approvalReviewOperation(
  tool: string,
  args: Record<string, unknown>,
): string {
  switch (tool) {
    case "bash":
    case "git_access": {
      const command = bashCommandArg(args);
      return command === undefined
        ? ""
        : sanitizeReviewOperation(command, 2048);
    }
    case "write":
    case "edit":
    case "insert":
    case "delete":
      for (const key of ["path", "file_path", "filePath"]) {
        const value = args[key];
        if (typeof value === "string" && value.trim() !== "") {
          return sanitizeReviewOperation(value, 1024);
        }
      }
      return "";
    default:
      return "";
  }
}

/** Extracts the latest trustworthy user request bounded for the reviewer. */
export function reviewUserIntent(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user" || message.systemInjected === true) continue;
    const content = message.content ?? "";
    if (content.trim() === "") return "";
    if (Array.from(content).length > 4096) return "";
    return sanitizeReviewText(content, 4096);
  }
  return "";
}

/** Appends a later user update to the tracked review intent. */
export function appendReviewIntent(intent: string, msg: Message): string {
  if (intent === "" || msg.role !== "user" || msg.systemInjected === true) {
    return intent;
  }
  const update = reviewUserIntent([msg]);
  const combined = `${intent}\nUser update: ${update}`;
  if (update === "" || Array.from(combined).length > 4096) return "";
  return combined;
}

/** Returns whether the AI reviewer is the active Agent-mode approver. */
export function aiReviewEnabled(
  mode: string,
  settings: Settings | undefined,
): boolean {
  return mode === "agent" && settings?.approval?.aiAutoReview === true;
}

/** Validates one review verdict into a decided allow/deny outcome. */
export function approvalReviewDecision(review: ApprovalReview): {
  approved: boolean;
  decided: boolean;
} {
  if (review.verdict === "allow") {
    const valid = review.reasonCode === "within_intent";
    return { approved: valid, decided: valid };
  }
  if (review.verdict === "deny") {
    switch (review.reasonCode) {
      case "outside_intent":
      case "unsafe_effect":
      case "unclear_scope":
      case "insufficient_context":
      case "review_failed":
      case "review_timeout":
        return { approved: false, decided: true };
    }
  }
  return { approved: false, decided: false };
}
