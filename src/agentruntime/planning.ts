// Read-only planning turn resolution and plan version/policy identity.
//
// A `/plan` request (or the legacy `/mode plan` form) enters a read-only
// planning turn whose tool surface is restricted to inspection tools and whose
// assistant response carries a plan version. The user may confirm only the
// latest plan version with `/plan execute <version>` while the policy context
// that produced it is unchanged. Replay cannot confirm execution.

import { createHash } from "node:crypto";
import type { Config } from "../agent/agent.ts";
import type { PlanningTurn } from "../agent/agent.ts";
import { type AllowConfig } from "../config/allow.ts";
import { type Message } from "../provider/types.ts";
import { type Sandbox } from "../sandbox/sandbox.ts";
import {
  entryMessage,
  generateID,
  type MessageEntry,
} from "../session/entry.ts";
import type { Manager as SessionManager } from "../session/manager.ts";
import { isPlanningRequest, MODE_OS, MODE_PLAN } from "./source.ts";
import type { ExecutionRuntime } from "./execution.ts";
import { RUN_STATE_COMPLETED } from "./run_state.ts";
import { levelString } from "../sandbox/sandbox.ts";
import {
  planningPrompt,
  planningSurface,
  planningTool,
} from "../agent/planning_surface.ts";

export { planningPrompt, planningSurface, planningTool };

function emptyPlanningTurn(): PlanningTurn {
  return {
    readOnly: false,
    confirmed: false,
    prompt: "",
    version: "",
    policy: "",
    footer: "",
  };
}

/** Extracts the user-facing planning text of one message. */
export function planningText(message: Message): string {
  const parts: string[] = [];
  if (message.content !== undefined && message.content !== "") {
    parts.push(message.content);
  }
  for (const block of message.contents ?? []) {
    if (block.type === "text" && block.text !== undefined) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function stableJSON(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJSON(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJSON(record[key])}`)
    .join(",")}}`;
}

function allowSnapshot(allow: AllowConfig | undefined): unknown {
  if (allow === undefined) return null;
  return {
    autoEdit: allow.autoEdit ?? false,
    editPaths: [...(allow.editPaths ?? [])],
    bashCommands: [...(allow.bashCommands ?? [])],
    bashPrefixes: [...(allow.bashPrefixes ?? [])],
  };
}

/**
 * Computes the policy fingerprint bound to a plan version. A confirmation is
 * valid only while every material policy input matches the issued plan.
 */
export function planPolicy(
  cfg: Pick<
    Config,
    "mode" | "multiAgent" | "workflows" | "allow" | "session" | "settings"
  >,
  backend: Sandbox | undefined,
): string {
  const values: unknown[] = [
    cfg.mode ?? "",
    cfg.multiAgent === true,
    cfg.workflows === true,
    allowSnapshot(cfg.allow),
  ];
  if (cfg.session !== undefined) {
    const header = cfg.session.getHeader();
    if (header !== null) {
      values.push(
        header.id ?? "",
        header.cwd ?? "",
        header.channelType ?? "",
        header.expertId ?? "",
      );
    }
    const dirs = cfg.session.getLatestAdditionalDirectories();
    if (dirs !== null) {
      values.push([...(dirs.directories ?? [])]);
    }
  }
  if (backend !== undefined) {
    values.push(backend.name(), levelString(backend.level()));
  }
  if (cfg.settings !== undefined) {
    values.push({
      sandbox: cfg.settings.sandbox ?? null,
      approval: cfg.settings.approval ?? null,
    });
  }
  try {
    return createHash("sha256").update(stableJSON(values)).digest("hex");
  } catch {
    return "";
  }
}

function planningStop(message: Message): boolean {
  return (
    (message.role === "assistant" && (message.planVersion ?? "") !== "") ||
    (message.role === "user" && isPlanningRequest(planningText(message)))
  );
}

/**
 * Returns recent non-system, non-tool messages newest-first, matching the
 * shared planning history window. When a session manager is present and this
 * is a foreground turn, the persisted entry log is authoritative.
 */
export function planningHistory(
  messages: readonly Message[],
  manager: SessionManager | undefined,
  background: boolean,
): Message[] {
  const recent: Message[] = [];
  if (manager !== undefined && !background) {
    for (let index = manager.entries.length - 1; index >= 0; index--) {
      const entry = manager.entries[index];
      if (entry.type !== entryMessage) continue;
      const message = (entry as MessageEntry).message;
      if (message.systemInjected === true || message.role === "toolResult") {
        continue;
      }
      recent.push(message);
      if (
        planningStop(message) &&
        !planningText(message).startsWith("/plan execute")
      ) {
        break;
      }
    }
    return recent;
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.systemInjected === true || message.role === "toolResult") {
      continue;
    }
    recent.push(message);
    if (
      planningStop(message) &&
      !planningText(message).startsWith("/plan execute")
    ) {
      break;
    }
  }
  return recent;
}

function resolvePlanningTurn(
  input: string,
  recent: readonly Message[],
  cfg: Pick<
    Config,
    "mode" | "multiAgent" | "workflows" | "allow" | "session" | "settings"
  >,
  backend: Sandbox | undefined,
  canConfirm: boolean,
  precedingVersion: string,
): PlanningTurn {
  let previous: Message | undefined;
  let active = false;
  for (let index = 0; index < recent.length; index++) {
    const message = recent[index];
    if (message.role === "assistant" && (message.planVersion ?? "") !== "") {
      previous = message;
      active = true;
      break;
    }
    if (message.role === "user") {
      const text = planningText(message);
      if (text === "/plan end") {
        break;
      }
      if (text.startsWith("/plan execute")) {
        if (
          index + 1 < recent.length &&
          (recent[index + 1].planVersion ?? "") !== "" &&
          text === `/plan execute ${recent[index + 1].planVersion}`
        ) {
          break;
        }
        continue;
      }
      if (isPlanningRequest(text)) {
        active = true;
        break;
      }
    }
  }
  if (!active && !isPlanningRequest(input)) {
    return emptyPlanningTurn();
  }
  const turn: PlanningTurn = {
    readOnly: true,
    confirmed: false,
    prompt: "",
    version: "",
    policy: "",
    footer: "",
  };
  if (input === "/plan end") {
    turn.prompt =
      "\n\nPlanning has ended. Only acknowledge the exit. Do not perform any work.";
    return turn;
  }
  const policy = planPolicy(cfg, backend);
  const fields = input
    .trim()
    .split(/\s+/)
    .filter((field) => field !== "");
  if (fields.length >= 2 && fields[0] === "/plan" && fields[1] === "execute") {
    if (
      !active ||
      previous === undefined ||
      (previous.planVersion ?? "") === "" ||
      recent.length === 0 ||
      (recent[0].planVersion ?? "") !== previous.planVersion ||
      input !== `/plan execute ${previous.planVersion}` ||
      !canConfirm ||
      cfg.mode === MODE_PLAN
    ) {
      turn.prompt =
        "\n\nThis plan confirmation is stale or unavailable. Explain that nothing was executed. Ask the user to review a fresh plan.";
      return turn;
    }
    if (
      precedingVersion === previous.planVersion &&
      policy !== "" &&
      previous.planPolicy === policy
    ) {
      return {
        readOnly: false,
        confirmed: true,
        prompt:
          "\n\nThe user confirmed the latest plan for implementation. Execute only that plan under the current tool and approval policy.",
        version: "",
        policy: "",
        footer: "",
      };
    }
    turn.prompt = `\n\nExecution permissions or available plan context changed (previous mode ${
      previous.planMode ?? ""
    }, current mode ${
      cfg.mode ?? ""
    }). Nothing was executed. Explain the change, restate the plan and require fresh confirmation.`;
  }
  turn.policy = policy;
  return turn;
}

/**
 * Resolves the planning turn for one model request. `messages` is the
 * conversation including the current user message at the tail.
 */
export function planningRequest(
  messages: readonly Message[],
  cfg: Pick<
    Config,
    "mode" | "multiAgent" | "workflows" | "allow" | "session" | "settings"
  >,
  backend: Sandbox | undefined,
  background: boolean,
): PlanningTurn {
  let current: Message | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && message.systemInjected !== true) {
      current = message;
      break;
    }
  }
  const input = current === undefined ? "" : planningText(current);
  let recent = planningHistory(messages, cfg.session, background);
  const latest =
    recent.length > 0 &&
    recent[0].role === "user" &&
    planningText(recent[0]) === input;
  if (latest) recent = recent.slice(1);
  let precedingVersion = "";
  if (messages.length >= 2) {
    precedingVersion = messages[messages.length - 2].planVersion ?? "";
  }
  const canConfirm =
    latest &&
    !background &&
    messages.length > 0 &&
    messages[messages.length - 1].systemInjected !== true;
  const turn = resolvePlanningTurn(
    input,
    recent,
    cfg,
    backend,
    canConfirm,
    precedingVersion,
  );
  if (background || turn.policy === "") {
    return turn;
  }
  if (cfg.mode === MODE_OS) {
    turn.prompt +=
      "\n\nNo read-only shell is available. Use only existing context and disclose this limitation.";
  }
  turn.version = generateID();
  const command = `/plan execute ${turn.version}`;
  const label = /[\p{Script=Han}]/u.test(input)
    ? `只读规划 · 执行 \`${command}\` · 继续讨论 \`/plan continue\` · 结束 \`/plan end\``
    : `Read-only plan · Execute \`${command}\` · Discuss \`/plan continue\` · Exit \`/plan end\``;
  turn.footer = `\n\n${label}`;
  return turn;
}

/** Adapter matching the Agent's three-argument planning resolver signature. */
export function agentPlanningResolver(
  messages: readonly Message[],
  cfg: Config,
  background: boolean,
): PlanningTurn {
  return planningRequest(messages, cfg, cfg.runSandbox, background);
}

/** Returns the newest conversation message from the persisted entry log. */
function latestPlanMessage(
  manager: SessionManager | undefined,
  execution: ExecutionRuntime | undefined,
): Message | undefined {
  if (manager === undefined) return undefined;
  const recent: Message[] = [];
  for (let index = manager.entries.length - 1; index >= 0; index--) {
    const entry = manager.entries[index];
    if (entry.type !== entryMessage) continue;
    const message = (entry as MessageEntry).message;
    if (message.systemInjected === true || message.role === "toolResult") {
      continue;
    }
    recent.push(message);
    break;
  }
  if (execution !== undefined) {
    const header = manager.getHeader();
    const run = execution.durable;
    if (
      run !== null &&
      header !== null &&
      run.sessionId === header.id &&
      execution.finished &&
      execution.state === RUN_STATE_COMPLETED &&
      run.assistantMessage !== undefined &&
      (recent.length === 0 ||
        recent[0].timestamp.getTime() <
          run.assistantMessage.timestamp.getTime())
    ) {
      return run.assistantMessage;
    }
  }
  if (recent.length === 0 || recent[0].role !== "assistant") {
    return undefined;
  }
  return recent[0];
}

/** Returns the current plan version from the session or completed Run. */
export function latestPlanVersion(
  manager: SessionManager | undefined,
  execution: ExecutionRuntime | undefined,
): string {
  return latestPlanMessage(manager, execution)?.planVersion ?? "";
}
