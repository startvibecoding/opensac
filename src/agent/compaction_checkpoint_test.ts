// Tests for the isolated compression checkpoint/reader sub-agent and the
// planned compaction commit path (ported from mothx compaction_test.go).

import { assertEquals, assert } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  type ChatParams,
  type Message,
  type Model,
  type StreamEvent,
  createAssistantMessage,
  createSystemInjectedUserMessage,
  createToolResultMessage,
  createUserMessage,
  streamDone,
  streamTextDelta,
  streamToolCall,
} from "../provider/types.ts";
import type { Provider } from "../provider/provider.ts";
import type { Tool, ToolContext, ToolResult } from "../tools/tool.ts";
import { createRegistry } from "../tools/tool.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { defaultCompactionSettings } from "../context/compaction.ts";
import { CompactionReadingBudgetError } from "../context/compaction_reader.ts";
import { ModelAwareTokenEstimator } from "../context/tokenizer.ts";
import { estimateGuardRequestTokens } from "./agent_context.ts";
import {
  Manager,
  createManager,
  forkSession,
  openByIDExact,
} from "../session/mod.ts";
import { closeAll as closeDatabases } from "../db/mod.ts";
import {
  checkpointPrompt,
  checkpointToolName,
  readingPrompt,
} from "./compaction_checkpoint.ts";
import { createAgent } from "./agent.ts";
import { test } from "#testing";

function testModel(contextWindow: number): Model {
  return {
    id: "test",
    name: "test",
    provider: "mock",
    reasoning: false,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 0,
  };
}

class SummaryRecorderProvider implements Provider {
  readonly modelList: Model[];
  readonly responses: StreamEvent[][];
  readonly calls: ChatParams[] = [];

  constructor(model: Model | Model[], responses: StreamEvent[][]) {
    this.modelList = Array.isArray(model) ? model : [model];
    this.responses = responses;
  }

  async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    const index = this.calls.length;
    this.calls.push({
      ...params,
      messages: params.messages.map((msg) => ({
        ...msg,
        contents: msg.contents?.map((block) => ({ ...block })),
      })),
      tools: params.tools?.map((tool) => ({ ...tool })),
      responseOptions:
        params.responseOptions === undefined
          ? undefined
          : { ...params.responseOptions },
    });
    const events = this.responses[Math.min(index, this.responses.length - 1)];
    for (const event of events) {
      yield event;
    }
    if (!events.some((event) => event.type === streamDone)) {
      yield { type: streamDone, stopReason: "stop" };
    }
  }

  name(): string {
    return "mock";
  }

  api(): string {
    return "mock";
  }

  models(): Model[] {
    return this.modelList;
  }

  getModel(id: string): Model | undefined {
    return this.modelList.find((m) => m.id === id);
  }
}

function textResponse(text: string): StreamEvent[] {
  return [{ type: streamTextDelta, textDelta: text }, { type: streamDone }];
}

function checkpointSubmission(summary: string): StreamEvent[] {
  return [
    {
      type: streamToolCall,
      toolCall: {
        id: "submit",
        name: checkpointToolName,
        arguments: JSON.stringify({ summary }),
      },
    },
    { type: streamDone },
  ];
}

function toolCallResponse(
  id: string,
  name: string,
  args: Record<string, unknown>,
): StreamEvent[] {
  return [
    {
      type: streamToolCall,
      toolCall: { id, name, arguments: JSON.stringify(args) },
    },
    { type: streamDone },
  ];
}

class FakeBashTool implements Tool {
  name(): string {
    return "bash";
  }
  description(): string {
    return "fake bash";
  }
  promptSnippet(): string {
    return "fake bash";
  }
  promptGuidelines(): string[] {
    return [];
  }
  parameters(): unknown {
    return { type: "object", properties: {} };
  }
  execute(_ctx: ToolContext, _params: Record<string, unknown>): ToolResult {
    return { text: "ok" };
  }
}

function messageText(message: Message): string {
  if ((message.content ?? "") !== "") return message.content ?? "";
  let out = "";
  for (const block of message.contents ?? []) {
    if (block.type === "text") out += block.text ?? "";
    if (block.type === "toolCall" && block.toolCall !== undefined) {
      out += `[tool:${block.toolCall.name}]`;
    }
  }
  return out;
}

function parentAgent(
  provider: Provider,
  model: Model,
  extraContext = "",
): {
  agent: ReturnType<typeof createAgent>;
  registry: ReturnType<typeof createRegistry>;
} {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-compaction-" });
  const registry = createRegistry(dir, createNoneSandbox());
  registry.register(new FakeBashTool());
  const agent = createAgent(
    {
      provider,
      model,
      mode: "yolo",
      extraContext,
      compactionSettings: defaultCompactionSettings(),
    },
    registry,
  );
  return { agent, registry };
}

test("Compaction isolated submission accepts only one checkpoint tool call", async () => {
  const model = testModel(8192);
  const text: StreamEvent = {
    type: streamTextDelta,
    textDelta: "untrusted plain text",
  };
  const wrong: StreamEvent = {
    type: streamToolCall,
    toolCall: { id: "other", name: "bash", arguments: "{}" },
  };
  const valid = checkpointSubmission("only this");
  const cases: Array<{
    name: string;
    responses: StreamEvent[][];
    want: string;
    calls: number;
  }> = [
    {
      name: "submit",
      responses: [[text, ...valid]],
      want: "only this",
      calls: 1,
    },
    {
      name: "correct invalid submission",
      responses: [checkpointSubmission(" "), valid],
      want: "only this",
      calls: 2,
    },
    {
      name: "submit on last iteration",
      responses: [
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        textResponse("invalid"),
        valid,
      ],
      want: "only this",
      calls: 10,
    },
    {
      name: "plain text",
      responses: [textResponse("untrusted plain text")],
      want: "",
      calls: 10,
    },
    {
      name: "other tool",
      responses: [[wrong, { type: streamDone }]],
      want: "",
      calls: 10,
    },
    {
      name: "multiple calls",
      responses: [[...valid.slice(0, 1), wrong, { type: streamDone }]],
      want: "",
      calls: 10,
    },
  ];

  for (const testCase of cases) {
    const provider = new SummaryRecorderProvider(model, testCase.responses);
    const { agent } = parentAgent(provider, model, "private parent context");
    agent.loadHistoryMessages([createUserMessage("protected recent message")]);
    let got = "";
    let err: unknown;
    try {
      got = await agent.summarizeMessagesWithSubAgent(
        undefined,
        [createUserMessage("summarize")],
        256,
      );
    } catch (caught) {
      err = caught;
    }
    assertEquals(got, testCase.want, testCase.name);
    assertEquals(err !== undefined, testCase.want === "", testCase.name);
    assertEquals(provider.calls.length, testCase.calls, testCase.name);
    for (const params of provider.calls) {
      assertEquals(params.systemPrompt, checkpointPrompt, testCase.name);
      assertEquals(params.tools?.length, 1, testCase.name);
      assertEquals(params.tools?.[0].name, checkpointToolName, testCase.name);
      assertEquals(
        params.responseOptions?.suppressConversation,
        true,
        testCase.name,
      );
      assertEquals(
        params.responseOptions?.toolChoice?.type,
        "required",
        testCase.name,
      );
    }
    const initial = provider.calls[0].messages;
    assertEquals(initial.length, 1, testCase.name);
    assertEquals(messageText(initial[0]), "summarize", testCase.name);
    assertEquals(agent.frozenToolDefinitions().length, 1);
    assertEquals(agent.frozenToolDefinitions()[0].name, "bash");
    assertEquals(agent.getMessages().length, 1);
  }
});

test("Compaction isolates large tool results before the final summary", async () => {
  const model = testModel(100000);
  const provider = new SummaryRecorderProvider(model, [
    checkpointSubmission("tool digest"),
    checkpointSubmission("final checkpoint"),
  ]);
  const settings = {
    ...defaultCompactionSettings(),
    keepRecentTokens: 1,
  };
  const { agent } = parentAgent(provider, model);
  agent.config.compactionSettings = settings;
  const output = " value".repeat(15000);
  agent.loadHistoryMessages([
    createUserMessage("old request"),
    createAssistantMessage([
      {
        type: "toolCall",
        toolCall: { id: "call", name: "read", arguments: {} },
      },
    ]),
    createToolResultMessage("call", "read", output, false),
    createUserMessage("protected request"),
  ]);
  const err = await agent.compact(
    { signal: new AbortController().signal },
    () => true,
    false,
  );
  assertEquals(err, undefined);
  assertEquals(provider.calls.length, 2);
  for (const params of provider.calls) {
    assertEquals(params.tools?.length, 1);
    assertEquals(params.tools?.[0].name, checkpointToolName);
  }
  const first = provider.calls[0].messages;
  assertEquals(first.length, 1);
  assert(messageText(first[0]).includes(output));
  const second = provider.calls[1].messages;
  assertEquals(second.length >= 4, true);
  assertEquals(messageText(second[0]), "old request");
  assert(messageText(second[2]).includes("tool digest"));
  assert(!messageText(second[second.length - 1]).includes("protected request"));
  const history = agent.getMessages();
  assertEquals(history.length, 2);
  assertEquals(history[0].content, "final checkpoint");
  assertEquals(history[1].content, "protected request");
});

test("Compaction adaptive reading bounds requests and uses notes", async () => {
  const model = testModel(8192);
  const provider = new SummaryRecorderProvider(model, [
    toolCallResponse("search", "context_search", {
      query: "needle",
      roles: ["toolResult"],
    }),
    toolCallResponse("read", "context_read", {
      start: 3,
      notes: "found evidence",
    }),
    checkpointSubmission("final"),
  ]);
  const settings = {
    ...defaultCompactionSettings(),
    keepRecentTokens: 1,
  };
  const { agent } = parentAgent(provider, model);
  agent.config.compactionSettings = settings;
  agent.loadHistoryMessages([
    createUserMessage("keep constraints"),
    createAssistantMessage([
      {
        type: "toolCall",
        toolCall: { id: "call", name: "read", arguments: {} },
      },
    ]),
    createToolResultMessage(
      "call",
      "read",
      " value".repeat(18000) + "needle",
      false,
    ),
    createUserMessage("protected request"),
  ]);
  const err = await agent.compact(
    { signal: new AbortController().signal },
    () => true,
    false,
  );
  assertEquals(err, undefined);
  assertEquals(provider.calls.length, 3);
  const history = agent.getMessages();
  assertEquals(history.length, 2);
  assertEquals(history[0].content, "final");
  assertEquals(history[1].content, "protected request");

  for (let index = 0; index < provider.calls.length; index++) {
    const call = provider.calls[index];
    const total =
      estimateGuardRequestTokens(
        call.systemPrompt,
        call.messages,
        call.tools ?? [],
        new ModelAwareTokenEstimator(model),
      ) + call.maxTokens;
    assert(total < model.contextWindow, `request ${index} must fit context`);
    assertEquals(call.tools?.length, 3);
    assertEquals(call.systemPrompt, readingPrompt);
    assert(messageText(call.messages[0]).includes("keep constraints"));
  }
  const second = messageText(provider.calls[1].messages[1]);
  const third = messageText(provider.calls[2].messages[1]);
  assert(second.includes("needle"));
  assert(!third.includes("needle"));
  assert(third.includes("found evidence"));
  assert(third.includes("Continue start=3"));
});

test("Compaction adaptive exhaustion returns the reading-budget error", async () => {
  const model = testModel(8192);
  for (const last of [
    checkpointSubmission(" "),
    toolCallResponse("late", "context_read", { start: 1 }),
  ]) {
    const responses: StreamEvent[][] = [];
    for (let index = 0; index < 9; index++) {
      responses.push(textResponse("invalid"));
    }
    responses.push(last);
    const provider = new SummaryRecorderProvider(model, responses);
    const { agent } = parentAgent(provider, model);
    let err: unknown;
    try {
      await agent.runCheckpoint(
        undefined,
        [
          createUserMessage("request"),
          createSystemInjectedUserMessage("summarize"),
        ],
        256,
        true,
      );
    } catch (caught) {
      err = caught;
    }
    assert(err instanceof CompactionReadingBudgetError);
    assertEquals(provider.calls.length, 10);
  }
});

test("Compaction isolated policy does not affect the parent turn", async () => {
  const model = testModel(8192);
  const provider = new SummaryRecorderProvider(model, [
    checkpointSubmission("summary"),
    textResponse("normal response"),
  ]);
  const { agent } = parentAgent(provider, model);
  const messages = [
    createUserMessage("request"),
    createSystemInjectedUserMessage("summarize"),
  ];
  const summary = await agent.runCheckpoint(undefined, messages, 256, true);
  assertEquals(summary, "summary");
  for await (const event of agent.runWithUserMessage(
    createUserMessage("continue"),
  )) {
    if (event.error !== undefined) {
      throw event.error;
    }
  }
  assertEquals(provider.calls.length, 2);
  const parent = provider.calls[1];
  assert(
    parent.systemPrompt !== readingPrompt &&
      parent.systemPrompt !== checkpointPrompt,
  );
  assertEquals(parent.tools?.length, 1);
  assertEquals(parent.tools?.[0].name, "bash");
  assert(parent.messages.length >= 2);
  assertEquals(parent.messages[0].systemInjected, true);
  assert(parent.responseOptions?.suppressConversation !== true);
});

test("Compaction commit rejects growth and stale history", async () => {
  const model = testModel(8192);
  const provider = new SummaryRecorderProvider(model, [
    checkpointSubmission("never"),
  ]);
  const { agent } = parentAgent(provider, model);
  agent.loadHistoryMessages([
    createUserMessage("previous"),
    createUserMessage("current"),
  ]);
  const [history, ids] = agent.getHistoryState();
  const plan = { firstKept: 1, pinnedUser: -1 };
  const growth = agent.commitCompaction(
    history,
    ids,
    {
      summary:
        "much longer than before and definitely much longer than the original context",
      firstKeptIndex: 1,
      tokensBefore: 2,
    },
    plan,
  );
  assert(growth instanceof Error);
  assertEquals(agent.getMessages().length, 2);

  agent.loadHistoryMessages([createUserMessage("steering")]);
  const stale = agent.commitCompaction(
    history,
    ids,
    { summary: "short", firstKeptIndex: 1, tokensBefore: 500 },
    plan,
  );
  assert(stale instanceof Error);
  assertEquals(agent.getMessages().length, 3);
});

test("Compaction commit persists pinned user through replay and fork", async () => {
  const work = nodeRuntime.makeTempDirSync({
    prefix: "opensac-compaction-store-",
  });
  const model = testModel(10000);
  const provider = new SummaryRecorderProvider(model, [
    checkpointSubmission("summary"),
  ]);
  // This focused session test uses the real manager while keeping the child
  // summary out of the provider call path: the summary comes from the exact
  // same isolated loop.
  const manager = createManager(work, join(work, "sessions"));
  manager.init();
  manager.startConversationTurn("turn", "intent", "run");
  const history: Message[] = [createUserMessage("review these edits exactly")];
  for (const id of ["first", "latest"]) {
    history.push(
      createAssistantMessage([
        { type: "toolCall", toolCall: { id, name: "read", arguments: {} } },
      ]),
    );
    history.push(
      createToolResultMessage(
        id,
        "read",
        id === "first" ? " value".repeat(7000) : "recent",
        false,
      ),
    );
  }
  for (const msg of history) manager.appendMessage(msg);
  const state = manager.getReplayState();
  const { agent } = parentAgent(provider, model);
  agent.config.session = manager;
  agent.loadHistoryState(state.messages, state.entryIDs);
  const plan = agent.autoCompactionPlan(true);
  assert(plan !== null);
  const err = await agent.compact(
    { signal: new AbortController().signal },
    () => true,
    false,
    plan,
  );
  assertEquals(err, undefined);
  manager.endConversationTurn("turn", "completed", "stop");
  const reopened = Manager.open(manager.getFile());
  const replay = reopened.getReplayState();
  assertEquals(replay.messages.length, 4);
  assertEquals(replay.entryIDs[1], state.entryIDs[0]);
  assertEquals(replay.messages[1].content, history[0].content);
  assertEquals(replay.messages[3].toolCallId, "latest");
  const fork = forkSession(manager.getSessionDir(), {
    sourceSessionId: manager.getHeader()!.id,
    requestId: "checkpoint-fork",
    titleMode: "",
  });
  const child = openByIDExact(manager.getSessionDir(), fork.sessionId);
  const childReplay = child.getReplayState();
  assertEquals(childReplay.messages.length, 4);
  assertEquals(childReplay.messages[1].content, history[0].content);
  assert(childReplay.entryIDs[1] !== state.entryIDs[0]);
  closeDatabases();
});
