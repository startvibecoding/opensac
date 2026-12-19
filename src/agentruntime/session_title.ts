//
// Runtime-owned session title generation. The Runtime owns the transient title
// subagent, durable persistence, and the no-overwrite rule; adapters only
// decide when a successful Run makes the best-effort request and project the
// result.

import { conversation, normalizeTitle } from "../ai/title/title.ts";
import {
  EVENT_ERROR,
  EVENT_RUN_FINISHED,
  taskStatusIsSuccessful,
} from "./events.ts";
import { type Model, type ThinkingLevel } from "../provider/types.ts";
import { type Provider } from "../provider/provider.ts";
import { createUserMessage, type Message } from "../provider/types.ts";
import {
  acquireMutation,
  latestSessionTitle,
  runtimeLeaseLost,
} from "../session/mod.ts";
import type { Manager as SessionManager } from "../session/manager.ts";
import { LsTool } from "../tools/ls.ts";
import { ReadTool } from "../tools/read.ts";
import { createRegistry } from "../tools/tool.ts";
import { MODE_YOLO } from "./source.ts";
import {
  sessionTitleToolName,
  SessionTitleTool,
} from "./session_title_tool.ts";
import type { SessionRuntime } from "./session_runtime.ts";

const sessionTitleAgentID = "session-title";
const sessionTitleAgentMaxIterations = 6;

/**
 * Supplies the resources captured for the completed conversational Run. The
 * Runtime owns the transient title subagent, durable persistence, and the
 * no-overwrite rule; adapters only decide when a successful Run makes the
 * best-effort request and project the result.
 */
export interface SessionTitleOptions {
  provider?: Provider;
  providerName?: string;
  model?: Model;
  /** Thinking level and output limit copied from the main Agent. */
  thinkingLevel?: ThinkingLevel;
  maxTokens?: number;
  /** True when maxTokens is the main Agent's resolved effective value. */
  maxTokensSet?: boolean;
  /** Runs after the generated title is durable; projection hook only. */
  onTitle?: (title: string) => void;
}

/**
 * Creates and persists one automatic title for a titleless session. Safe to
 * call after every completed Run: an existing title is never overwritten, and
 * only one title subagent may be in flight per SessionRuntime.
 *
 * Generation runs in a transient Agent with no session manager, so its
 * messages, reasoning, and tool results are never persisted. Its registry is
 * restricted to read, ls, and the in-memory set_title tool. A title is accepted
 * only when the subagent calls set_title; assistant text is not a title output
 * channel. Thinking level and max tokens come from the main Agent.
 *
 * A cancelled signal never performs the durable write, so Runtime shutdown
 * cannot leave a late title entry behind. A failed or tool-less attempt leaves
 * the session untitled for a later retry instead of storing the first user
 * message as if it were AI-generated.
 */
export async function generateSessionTitle(
  runtime: SessionRuntime,
  signal: AbortSignal | undefined,
  opts: SessionTitleOptions = {},
): Promise<string> {
  if (runtime.closed) throw new Error("agent runtime is closed");
  const manager = runtime.manager;
  if (manager === undefined) {
    throw new Error("session manager is unavailable");
  }
  if (runtime.registry === null) {
    throw new Error("session tool registry is unavailable");
  }
  if (manager.getHeader() !== null && manager.getFile() !== "") {
    // The completed Run persists its terminal assistant entry through the Run
    // store; refresh the manager so the bounded title conversation includes it.
    manager.reload();
  }

  const titleProvider = opts.provider ?? runtime.provider ?? undefined;
  const model = opts.model ?? runtime.model ?? undefined;
  if (titleProvider === undefined) {
    throw new Error("title provider is unavailable");
  }
  if (model === undefined) {
    throw new Error("title model is unavailable");
  }
  const providerName = opts.providerName ?? runtime.providerName;
  const thinkingLevel =
    opts.thinkingLevel !== undefined && opts.thinkingLevel !== ""
      ? opts.thinkingLevel
      : runtime.thinkingLevel;

  if ((await currentSessionTitle(manager)) !== "") return "";

  if (runtime.titleGenerating) return "";
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  runtime.titleGenerating = true;
  runtime.titleAbort = controller;
  try {
    if (controller.signal.aborted) throw abortError(controller.signal);
    const name = await runSessionTitleAgent(runtime, {
      provider: titleProvider,
      providerName,
      model,
      thinkingLevel,
      maxTokens: opts.maxTokens,
      maxTokensSet: opts.maxTokensSet,
      conversation: manager.getMessages(),
      signal: controller.signal,
    });
    if (controller.signal.aborted) throw abortError(controller.signal);
    const trimmed = name.trim();
    if (trimmed === "") {
      throw new Error("title subagent did not set a title");
    }

    // The subagent is detached from the completed Run, so another adapter or
    // process may have titled the session meanwhile. Re-read the durable
    // projection immediately before the write and never overwrite it. The
    // write itself takes the shared mutation lease, exactly like every other
    // non-execution session mutation.
    const sessionDir = manager.getSessionDir();
    const header = manager.getHeader();
    const sessionId = header?.id ?? "";
    const guard =
      sessionDir !== "" &&
      sessionId !== "" &&
      runtimeLeaseLost(sessionDir, sessionId) === undefined
        ? acquireMutation(sessionDir, sessionId)
        : null;
    try {
      if (manager.getHeader() !== null && manager.getFile() !== "") {
        manager.reload();
      }
      if (currentSessionTitle(manager) !== "") return "";
      if (runtime.closed) throw new Error("agent runtime is closed");
      manager.appendSessionTitle(trimmed, "auto");
      opts.onTitle?.(trimmed);
      return trimmed;
    } finally {
      guard?.release();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    runtime.titleGenerating = false;
    if (runtime.titleAbort === controller) runtime.titleAbort = null;
  }
}

interface SessionTitleAgentInput {
  provider: Provider;
  providerName: string;
  model: Model;
  thinkingLevel: ThinkingLevel;
  maxTokens: number | undefined;
  maxTokensSet: boolean | undefined;
  conversation: Message[];
  signal: AbortSignal;
}

async function runSessionTitleAgent(
  runtime: SessionRuntime,
  input: SessionTitleAgentInput,
): Promise<string> {
  const base = runtime.registry;
  const workDir = base?.getWorkDir() ?? runtime.workDir;
  const registry = createRegistry(
    workDir,
    base?.getSandbox(),
    base?.shellPath() ?? "",
  );
  const titleTool = new SessionTitleTool();
  registry.register(new ReadTool(registry));
  registry.register(new LsTool(registry));
  registry.register(titleTool);

  const titleAgent = runtime.buildTransientAgent(registry, {
    id: sessionTitleAgentID,
    provider: input.provider,
    providerName: input.providerName,
    model: input.model,
    settings: runtime.resourceSettings ?? undefined,
    mode: MODE_YOLO,
    thinkingLevel: input.thinkingLevel,
    maxTokens: input.maxTokens,
    maxTokensSet: input.maxTokensSet,
    extraContext: sessionTitleAgentInstructions,
    maxIterations: sessionTitleAgentMaxIterations,
    auxiliaryRole: true,
    minimalContext: true,
  });

  let messages = conversation(input.conversation);
  if (messages.length === 0) {
    throw new Error("conversation has no titleable messages");
  }
  messages = [...messages, createUserMessage(sessionTitleAgentPrompt)];

  let terminal = false;
  let runErr: Error | undefined;
  for await (const event of titleAgent.runWithMessages(
    messages,
    input.signal,
  )) {
    if (event.type === EVENT_ERROR && runErr === undefined) {
      runErr = event.error ?? new Error("title subagent error");
    } else if (event.type === EVENT_RUN_FINISHED) {
      terminal = true;
      if (event.status !== undefined && !taskStatusIsSuccessful(event.status)) {
        if (event.error !== undefined) throw event.error;
        throw new Error(`title subagent finished with status ${event.status}`);
      }
    }
  }
  if (input.signal.aborted) throw abortError(input.signal);
  if (!terminal) {
    throw new Error(
      "title subagent event stream closed without a terminal result",
    );
  }
  if (runErr !== undefined) throw runErr;
  const [name, ok] = titleTool.value();
  if (!ok) {
    throw new Error(`title subagent did not call ${sessionTitleToolName}`);
  }
  return name;
}

const sessionTitleAgentInstructions = `You are a small, transient session-title subagent.

Your only objective is to name the conversation. The conversation is already provided in your message history. You may use read and ls only when a referenced project file or directory is necessary to understand the topic. You cannot edit files, run commands, or persist conversation content.

The title must be concise, plain text, in the user's language, and at most 50 characters. Decide the title, then call set_title exactly once. The tool call is the only accepted title output: do not answer with the title as plain text, and do not explain your choice.`;

const sessionTitleAgentPrompt = `Create the session title now. Use read or ls only if the conversation cannot be named accurately without inspecting a referenced path. Call set_title exactly once with the final title, then stop.`;

/**
 * Reads both the Manager projection and the durable session title. A read
 * failure fails closed: an optional title request must not risk overwriting a
 * title whose state cannot be established.
 */
function currentSessionTitle(manager: SessionManager): string {
  const info = manager.getLatestSessionInfo();
  if (info !== null && info.name.trim() !== "") {
    return info.name.trim();
  }
  const header = manager.getHeader();
  if (header === null || header.id.trim() === "") return "";
  const latest = latestSessionTitle(manager.getSessionDir(), header.id);
  return normalizeTitle(latest.name ?? "");
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted.", "AbortError");
}
