//
// The non-overridable source policy evaluated before approval: a forced mode
// controls agent behavior only, it never disables this guard. High-risk bash
// detection tokenizes shell control operators and executable paths so quoting,
// compound commands, and common flag variants cannot bypass it.
//
// Deviation: Go's `(p ExecutionPolicy) EvaluateToolCall` method maps to the
// standalone `evaluateToolCall(policy, toolName, args)` free function so this
// module stays free of a source.ts import cycle.

import { isIP } from "node:net";
import {
  type BeforeToolCallContext,
  type ToolCallBlockResult,
} from "../agent/agent.ts";
import { type BashDecision } from "../agent/agent_approval.ts";
import { type Sandbox } from "../sandbox/sandbox.ts";
import { Level } from "../sandbox/sandbox.ts";
import type { ExecutionPolicy } from "./source.ts";

/** CommandRisk is the unattended-execution risk assigned to a bash command. */
export type CommandRisk = "low" | "medium" | "high";

export const COMMAND_RISK_LOW: CommandRisk = "low";
export const COMMAND_RISK_MEDIUM: CommandRisk = "medium";
export const COMMAND_RISK_HIGH: CommandRisk = "high";

/** ToolCallPolicyDecision is the source policy result for one tool call. */
export interface ToolCallPolicyDecision {
  block: boolean;
  reason: string;
}

/** The empty (allow) decision returned when no source policy applies. */
const ALLOW: ToolCallPolicyDecision = { block: false, reason: "" };

/**
 * Applies non-overridable source policy before approval. A forced mode controls
 * agent behavior only; it never disables this guard.
 */
export function evaluateToolCall(
  policy: ExecutionPolicy,
  toolName: string,
  args: Record<string, unknown> | undefined,
): ToolCallPolicyDecision {
  if (!requiresHardCommandGuard(policy) || toolName !== "bash") {
    return ALLOW;
  }
  const command =
    typeof args?.["command"] === "string" ? (args["command"] as string) : "";
  if (classifyBashCommand(command) !== COMMAND_RISK_HIGH) {
    return ALLOW;
  }
  return {
    block: true,
    reason: "execution policy blocked high risk bash command",
  };
}

/**
 * Reports whether high-risk bash commands must be blocked for this source.
 * Interactive sources keep approval semantics, while channel-forced and
 * unattended sources cannot ask a human and therefore apply the hard guard.
 */
export function requiresHardCommandGuard(policy: ExecutionPolicy): boolean {
  switch (policy.source) {
    case "wechat":
    case "feishu":
    case "cron":
    case "cli":
    case "":
      return true;
    default:
      return false;
  }
}

// --- Step-wise sandbox approval classification ------------------------------

const literalShellToken = new RegExp(
  "^([ \\t]+|&&|\\|\\||[;|\\n]|'[^']*'|\"[^\"$`\\\\]*\"|[^ \\t\\r\\n;&|<>`$(){}\\\\'\"#]+)",
);

function literalCommands(
  input: string,
  blacklist: string[],
): { commands: string[][]; blacklisted: boolean } | null {
  let command = input;
  let segment = command;
  let fields: string[] = [];
  let word = "";
  let inWord = false;
  let blacklisted = false;
  const commands: string[][] = [];
  while (command !== "") {
    const match = literalShellToken.exec(command);
    if (match === null) return null;
    let token = match[1];
    command = command.slice(token.length);
    const first = token[0];
    if (
      first === " " ||
      first === "\t" ||
      first === "\n" ||
      first === ";" ||
      first === "|" ||
      first === "&"
    ) {
      if (inWord) {
        fields.push(word);
        word = "";
        inWord = false;
      }
      if (first === "\t" || first === " ") continue;
      if (fields.length === 0) {
        if (token === "\n") {
          segment = command;
          continue;
        }
        return null;
      }
      const rawEnd = segment.length - token.length - command.length;
      const raw = segment.slice(0, Math.max(0, rawEnd)).trim();
      blacklisted = blacklisted || blacklistedSegment(raw, fields, blacklist);
      commands.push(fields);
      segment = command;
      fields = [];
    } else {
      if (first === "'" || first === '"') {
        token = token.slice(1, -1);
      } else if (/[*?[]/.test(token)) {
        return null;
      }
      word += token;
      inWord = true;
    }
  }
  if (inWord) fields.push(word);
  if (fields.length === 0) return null;
  commands.push(fields);
  return {
    commands,
    blacklisted:
      blacklisted || blacklistedSegment(segment.trim(), fields, blacklist),
  };
}

function blacklistedSegment(
  raw: string,
  fields: string[],
  blacklist: string[],
): boolean {
  if (blacklist.length === 0) return false;
  const normalized = fields.join(" ");
  for (const prefix of blacklist) {
    if (raw.startsWith(prefix) || normalized.startsWith(prefix)) return true;
  }
  return false;
}

const sedPrintRange = /^[0-9]+(,([0-9]+|\$))?p$/;

function routineCurl(fields: string[]): boolean {
  if (fields.length < 2) return false;
  for (const flag of fields.slice(1, fields.length - 1)) {
    if (flag.length < 2 || flag[0] !== "-") return false;
    if (flag.slice(1).replace(/[fsSLI]/g, "") !== "") return false;
  }
  const raw = fields[fields.length - 1];
  if (/[{}[\]\\]/.test(raw)) return false;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return false;
  }
  if (
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    target.username !== "" ||
    target.password !== "" ||
    target.search !== ""
  ) {
    return false;
  }
  let host = target.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "") return false;
  if (isIP(host) !== 0) return isGlobalUnicast(host);
  const dot = host.indexOf(".");
  if (dot < 0 || dot === host.length - 1) return false;
  if (
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  const last = host.slice(host.lastIndexOf(".") + 1);
  return last.length >= 2 && /^[a-z]+$/.test(last);
}

function isGlobalUnicast(addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) {
    const parts = addr.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  if (family === 6) {
    const lower = addr.toLowerCase();
    if (lower === "::" || lower === "::1") return false;
    if (
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    )
      return false;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return false;
    if (lower.startsWith("ff")) return false;
    if (lower.startsWith("::ffff:")) {
      return isGlobalUnicast(lower.slice("::ffff:".length));
    }
    return true;
  }
  return false;
}

function gitInspection(fields: string[]): boolean {
  let args = fields;
  while (args.length > 1) {
    switch (args[1]) {
      case "-C":
        if (args.length < 4) return false;
        args = args.slice(2);
        break;
      case "--no-pager":
      case "--no-optional-locks":
        args = args.slice(1);
        break;
      case "branch":
        return (
          args.length === 2 ||
          (args.length === 3 && args[2] === "--show-current")
        );
      case "status":
      case "diff":
      case "log":
      case "show":
      case "ls-files":
      case "ls-tree":
      case "rev-parse":
      case "grep":
      case "blame":
      case "diff-tree":
        for (const argument of args.slice(2)) {
          if (
            argument.startsWith("--output") ||
            argument.startsWith("--ext-diff") ||
            argument.startsWith("--textconv") ||
            argument.startsWith("--open-files-in-pager") ||
            argument.startsWith("-O")
          ) {
            return false;
          }
        }
        return true;
      default:
        return false;
    }
  }
  return false;
}

function routineBuildCommand(fields: string[]): boolean {
  if (fields.length < 2) return false;
  let args = fields;
  switch (args[0]) {
    case "go": {
      if (args[1] === "env") {
        for (const argument of args.slice(2)) {
          if (argument.startsWith("-") && argument !== "-json") return false;
        }
        return true;
      }
      if (!["test", "build", "vet", "list", "fmt", "version"].includes(args[1]))
        return false;
      const valueFlags = new Set([
        "-run",
        "-count",
        "-timeout",
        "-parallel",
        "-p",
        "-tags",
        "-bench",
        "-benchtime",
        "-skip",
        "-shuffle",
      ]);
      const boolFlags = new Set([
        ".",
        "-v",
        "-race",
        "-short",
        "-json",
        "-cover",
        "-failfast",
        "-trimpath",
      ]);
      for (let index = 2; index < args.length; index++) {
        const argument = args[index];
        const eq = argument.indexOf("=");
        const flag = eq >= 0 ? argument.slice(0, eq) : argument;
        if (valueFlags.has(flag)) {
          if (eq < 0) {
            index++;
            if (index >= args.length || args[index].startsWith("-"))
              return false;
          }
          continue;
        }
        if (boolFlags.has(argument)) continue;
        if (
          !argument.startsWith("./") ||
          argument.includes("/../") ||
          argument.endsWith("/..")
        )
          return false;
      }
      return true;
    }
    case "npm":
    case "yarn":
    case "pnpm":
      if (args[1] === "run") args = args.slice(1);
      if (args.length === 2 && args[1] === "typecheck") return true;
      break;
    case "cargo":
      if (
        (args.length === 3 && args[1] === "fmt" && args[2] === "--check") ||
        (args.length === 2 && args[1] === "clippy")
      ) {
        return true;
      }
      break;
    case "make":
      break;
    default:
      return false;
  }
  if (args.length !== 2) return false;
  return ["build", "test", "check", "lint"].includes(args[1]);
}

function commandApproval(fields: string[]): {
  required: boolean;
  known: boolean;
} {
  switch (fields[0]) {
    case "curl":
      return { required: !routineCurl(fields), known: true };
    case "ls":
    case "pwd":
    case "cat":
    case "head":
    case "tail":
    case "wc":
    case "grep":
    case "whoami":
    case "cd":
    case "echo":
    case "printf":
    case "which":
    case "type":
    case "uname":
    case "stat":
    case "du":
    case "df":
    case "tree":
    case "dirname":
    case "basename":
    case "realpath":
    case "readlink":
    case "nl":
    case "cut":
    case "uniq":
    case "tr":
    case "true":
    case "false":
    case "gofmt":
    case "pytest":
      return { required: false, known: true };
    case "command":
      return {
        required:
          fields.length < 3 || (fields[1] !== "-v" && fields[1] !== "-V"),
        known: true,
      };
    case "sort":
    case "diff":
      for (const argument of fields.slice(1)) {
        if (
          argument.startsWith("--") ||
          (argument.startsWith("-") && /[oP]/.test(argument))
        ) {
          return { required: true, known: true };
        }
      }
      return { required: false, known: true };
    case "sed":
      if (
        fields.length < 3 ||
        fields[1] !== "-n" ||
        !sedPrintRange.test(fields[2])
      ) {
        return { required: true, known: true };
      }
      for (const argument of fields.slice(3)) {
        if (argument.startsWith("-")) return { required: true, known: true };
      }
      return { required: false, known: true };
    case "find":
      for (const argument of fields.slice(1)) {
        switch (argument) {
          case "-delete":
          case "-exec":
          case "-execdir":
          case "-ok":
          case "-okdir":
          case "-fprint":
          case "-fprint0":
          case "-fprintf":
          case "-fls":
            return { required: true, known: true };
        }
      }
      return { required: false, known: true };
    case "rg":
      for (const argument of fields.slice(1)) {
        if (
          argument.startsWith("--pre") ||
          argument.startsWith("--hostname-bin")
        ) {
          return { required: true, known: true };
        }
      }
      return { required: false, known: true };
    case "go":
    case "cargo":
    case "npm":
    case "yarn":
    case "pnpm":
    case "make":
      return { required: !routineBuildCommand(fields), known: true };
    case "git":
      return { required: !gitInspection(fields), known: true };
    default:
      return { required: false, known: false };
  }
}

/**
 * Evaluates one bash command against the run sandbox and classifies exactly
 * which approval is needed. It inspects every shell segment, distinguishes
 * routine development work from one-shot Git metadata writes, and returns a
 * conservative decision for unknown or unparsable commands.
 */
export function sandboxBashApproval(
  command: string,
  backend: Sandbox | undefined,
  blacklist: string[],
): BashDecision {
  const ask: BashDecision = { required: true, decided: true };
  const parsed = literalCommands(command, blacklist);
  if (parsed === null || parsed.commands.length === 0) return ask;
  const isolated = backend !== undefined && backend.level() !== Level.None;
  const reportsGitProtection = typeof backend?.gitWriteProtected === "function";
  const gitProtected =
    !reportsGitProtection || backend!.gitWriteProtected!() === true;
  let required = parsed.blacklisted;
  let gitAccess = false;
  let unknown = false;
  let gitOnly = true;
  for (const fields of parsed.commands) {
    if (fields[0] === "git") {
      if (gitInspection(fields)) {
        if (isolated && !reportsGitProtection) {
          gitAccess = true;
          continue;
        }
        continue;
      }
      required = true;
      if (
        isolated &&
        ((gitProtected && reportsGitProtection) || !reportsGitProtection)
      ) {
        gitAccess = true;
      }
      continue;
    }
    gitOnly = false;
    const { required: segmentRequired, known } = commandApproval(fields);
    if (segmentRequired || containsHighRiskBash(fields.join(" "))) {
      required = true;
    }
    if (!known) {
      if (parsed.commands.length > 1 || /["']/.test(command)) {
        required = true;
      } else {
        unknown = true;
      }
    }
  }
  if (!isolated) {
    if (required || containsHighRiskBash(command)) return ask;
    return {};
  }
  if (gitAccess) {
    if (!gitOnly) {
      return {
        required: true,
        decided: true,
        blockReason: "Run Git metadata changes separately from other commands",
        gitAccess: true,
      };
    }
    return { required, decided: true, gitAccess: true };
  }
  if (required) return ask;
  if (unknown) return {};
  return { decided: true, required: false };
}

/**
 * Classifies command risk for unattended execution. High risk detection
 * tokenizes shell control operators and executable paths so quoting, compound
 * commands, and common flag variants cannot bypass it.
 */
export function classifyBashCommand(command: string): CommandRisk {
  command = command.trim();
  if (containsHighRiskBash(command)) {
    return COMMAND_RISK_HIGH;
  }

  const mediumRiskPrefixes = [
    "mv ",
    "cp -r",
    "git push",
    "git reset --hard",
    "git clean",
    "npm publish",
    "go install",
    "apt ",
    "yum ",
    "brew ",
    "pip install",
    "docker ",
    "kubectl ",
    "curl ",
    "wget ",
    "ssh ",
    "scp ",
  ];
  for (const prefix of mediumRiskPrefixes) {
    if (command.startsWith(prefix)) {
      return COMMAND_RISK_MEDIUM;
    }
  }

  const lowRiskPrefixes = [
    "go ",
    "make ",
    "npm ",
    "yarn ",
    "node ",
    "python ",
    "pip ",
    "git status",
    "git log",
    "git diff",
    "git branch",
    "ls",
    "cat ",
    "head ",
    "tail ",
    "wc ",
    "echo ",
    "printf ",
    "grep ",
    "find ",
    "which ",
    "type ",
    "cd ",
    "pwd",
    "env",
    "printenv",
  ];
  for (const prefix of lowRiskPrefixes) {
    if (command.startsWith(prefix)) {
      return COMMAND_RISK_LOW;
    }
  }

  return COMMAND_RISK_MEDIUM;
}

function containsHighRiskBash(command: string): boolean {
  const tokens = bashRiskTokens(command);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const base = executableBase(token);
    switch (true) {
      case base === "rm":
        if (
          segmentHasFlag(tokens, i + 1, "r", "--recursive") ||
          segmentHasFlag(tokens, i + 1, "R", "--recursive")
        ) {
          return true;
        }
        break;
      case base === "dd" || base === "shred" || base.startsWith("mkfs"):
        return true;
      case base === "chmod":
        if (
          segmentContains(tokens, i + 1, "777") ||
          segmentHasFlag(tokens, i + 1, "R", "--recursive")
        ) {
          return true;
        }
        break;
      case base === "chown":
        if (segmentHasFlag(tokens, i + 1, "R", "--recursive")) {
          return true;
        }
        break;
      case base === "sudo" ||
        base === "su" ||
        base === "shutdown" ||
        base === "reboot" ||
        base === "halt":
        return true;
      case base === "killall":
        return true;
      case base === "kill":
        if (
          segmentContains(tokens, i + 1, "-9", "--signal=KILL", "--signal=9")
        ) {
          return true;
        }
        break;
      case base === "eval" || base === "exec":
        return true;
      case isShellExecutable(base):
        if (segmentHasFlag(tokens, i + 1, "c", "--command")) {
          return true;
        }
        break;
      case isInlineInterpreter(base):
        if (
          segmentHasFlag(tokens, i + 1, "c", "--command") ||
          segmentHasFlag(tokens, i + 1, "e", "--eval")
        ) {
          return true;
        }
        break;
      case base === "git":
        if (
          segmentContainsSequence(tokens, i + 1, "reset", "--hard") ||
          segmentContainsForcedGitClean(tokens, i + 1)
        ) {
          return true;
        }
        break;
      case base === "find":
        if (segmentContains(tokens, i + 1, "-delete")) {
          return true;
        }
        break;
    }

    if (
      token === ">" &&
      i + 1 < tokens.length &&
      tokens[i + 1].startsWith("/dev/")
    ) {
      return true;
    }
    if (
      token === "|" &&
      i + 1 < tokens.length &&
      isShellExecutable(executableBase(tokens[i + 1]))
    ) {
      return true;
    }
  }
  return false;
}

function bashRiskTokens(command: string): string[] {
  command = replaceShellOperators(command);
  command = command.replace(/['"\\]/g, "");
  return command.split(/\s+/).filter((token) => token !== "");
}

/**
 * Mirrors `strings.NewReplacer`'s left-to-right, longest-match-at-each-position
 * semantics for the shell operators; a naive ordered replace would re-split the
 * spaces it inserts around a two-character operator.
 */
function replaceShellOperators(command: string): string {
  const keys: Array<[string, string]> = [
    ["&&", " && "],
    ["||", " || "],
    [">>", " >> "],
    ["<<", " << "],
    [";", " ; "],
    ["|", " | "],
    ["&", " & "],
    [">", " > "],
    ["<", " < "],
    ["(", " ( "],
    [")", " ) "],
    ["{", " { "],
    ["}", " } "],
    ["`", " ` "],
    ["\n", " ; "],
    ["\r", " ; "],
  ];
  let out = "";
  for (let i = 0; i < command.length;) {
    let matched: [string, string] | null = null;
    for (const entry of keys) {
      if (command.startsWith(entry[0], i)) {
        if (matched === null || entry[0].length > matched[0].length) {
          matched = entry;
        }
      }
    }
    if (matched !== null) {
      out += matched[1];
      i += matched[0].length;
    } else {
      out += command[i];
      i++;
    }
  }
  return out;
}

function executableBase(token: string): string {
  return pathBase(token.trim());
}

/** Mirrors Go's `path.Base` (always forward-slash separated). */
function pathBase(value: string): string {
  if (value === "") return ".";
  let v = value;
  while (v.length > 1 && v.endsWith("/")) v = v.slice(0, -1);
  if (v === "/") return "/";
  const idx = v.lastIndexOf("/");
  return idx >= 0 ? v.slice(idx + 1) : v;
}

function isShellExecutable(base: string): boolean {
  switch (base) {
    case "sh":
    case "bash":
    case "dash":
    case "zsh":
    case "ksh":
    case "fish":
      return true;
    default:
      return false;
  }
}

function isInlineInterpreter(base: string): boolean {
  switch (base) {
    case "python":
    case "python2":
    case "python3":
    case "node":
    case "perl":
    case "ruby":
    case "php":
    case "pwsh":
    case "powershell":
      return true;
    default:
      return false;
  }
}

function isShellBoundary(token: string): boolean {
  switch (token) {
    case ";":
    case "&&":
    case "||":
    case "|":
    case "&":
    case "(":
    case ")":
    case "{":
    case "}":
    case "`":
    case ">":
    case ">>":
    case "<":
    case "<<":
      return true;
    default:
      return false;
  }
}

function segmentEnd(tokens: string[], start: number): number {
  let end = start;
  while (end < tokens.length && !isShellBoundary(tokens[end])) {
    end++;
  }
  return end;
}

function segmentContains(
  tokens: string[],
  start: number,
  ...values: string[]
): boolean {
  const end = segmentEnd(tokens, start);
  for (const token of tokens.slice(start, end)) {
    for (const value of values) {
      if (token === value) return true;
    }
  }
  return false;
}

function segmentHasFlag(
  tokens: string[],
  start: number,
  shortFlag: string,
  longFlag: string,
): boolean {
  const end = segmentEnd(tokens, start);
  for (const token of tokens.slice(start, end)) {
    if (token === longFlag || token.startsWith(`${longFlag}=`)) {
      return true;
    }
    if (
      token.startsWith("-") &&
      !token.startsWith("--") &&
      token.slice(1).includes(shortFlag)
    ) {
      return true;
    }
  }
  return false;
}

function segmentContainsSequence(
  tokens: string[],
  start: number,
  first: string,
  second: string,
): boolean {
  const end = segmentEnd(tokens, start);
  let firstSeen = false;
  for (const token of tokens.slice(start, end)) {
    if (token === first) {
      firstSeen = true;
      continue;
    }
    if (firstSeen && token === second) {
      return true;
    }
  }
  return false;
}

function segmentContainsForcedGitClean(
  tokens: string[],
  start: number,
): boolean {
  const end = segmentEnd(tokens, start);
  let cleanSeen = false;
  for (const token of tokens.slice(start, end)) {
    if (token === "clean") {
      cleanSeen = true;
      continue;
    }
    if (cleanSeen && token.startsWith("-") && token.includes("f")) {
      return true;
    }
  }
  return false;
}

/**
 * Composes the non-overridable source policy with an adapter hook. The source
 * policy always runs first, so a forced high-risk bash command cannot be
 * overridden by an adapter's approval callback.
 */
export function beforeToolCallForPolicy(
  policy: ExecutionPolicy,
  adapterHook?:
    ((ctx: BeforeToolCallContext) => ToolCallBlockResult | undefined) | null,
): ((ctx: BeforeToolCallContext) => ToolCallBlockResult | undefined) | null {
  if (
    !requiresHardCommandGuard(policy) &&
    (adapterHook === undefined || adapterHook === null)
  ) {
    return null;
  }
  return (ctx: BeforeToolCallContext): ToolCallBlockResult | undefined => {
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const decision = evaluateToolCall(policy, ctx.toolCall.name, args);
    if (decision.block) {
      return { block: true, reason: decision.reason };
    }
    if (adapterHook !== undefined && adapterHook !== null) {
      return adapterHook(ctx);
    }
    return undefined;
  };
}
