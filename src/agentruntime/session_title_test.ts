import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assert, assertEquals } from "../compat/assert.ts";
import {
  type ChatParams,
  createAssistantMessage,
  createUserMessage,
  type Model,
  type Provider,
  streamDone,
  streamStart,
  streamTextDelta,
  streamToolCall,
  type StreamEvent,
} from "../provider/mod.ts";
import { createManager } from "../session/manager.ts";
import { acquireExecutionAdmission } from "../session/mod.ts";
import { closeDatabases } from "../session/root_db.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { createRegistry } from "../tools/tool.ts";
import { attachSessionResources } from "./attach.ts";
import { EVENT_RUN_FINISHED } from "./events.ts";
import {
  SessionTitleTool,
  sessionTitleToolName,
} from "./session_title_tool.ts";
import { SOURCE_CLI } from "./source.ts";
import { test } from "#testing";

function testModel(overrides: Partial<Model> = {}): Model {
  return {
    id: "generic-model",
    name: "Generic Model",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
    ...overrides,
  };
}

class ScriptedProvider implements Provider {
  readonly modelList: Model[];
  readonly responses: StreamEvent[][];
  readonly params: ChatParams[] = [];
  nativeTitle = false;

  constructor(models: Model[], responses: StreamEvent[][]) {
    this.modelList = models;
    this.responses = responses;
  }

  async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    const index = this.params.length;
    this.params.push(params);
    const events = this.responses[index] ?? [
      { type: streamStart },
      { type: streamDone, stopReason: "stop" },
    ];
    for (const event of events) {
      if (params.abort?.aborted) return;
      yield event;
    }
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "scripted";
  }

  models(): Model[] {
    return this.modelList;
  }

  getModel(_id: string): Model | undefined {
    return this.modelList[0];
  }

  supportsNativeTitle(): boolean {
    return this.nativeTitle;
  }
}

async function titleFixture() {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-title-work-",
  });
  const root = nodeRuntime.makeTempDirSync({ prefix: "opensac-title-root-" });
  const manager = createManager(workDir, root);
  manager.init();
  const registry = createRegistry(workDir, createNoneSandbox());
  const runtime = await attachSessionResources({
    source: SOURCE_CLI,
    workDir,
    manager,
    registry,
  });
  return { manager, runtime };
}

test("GenerateSessionTitleUsesTransientToolCallAgent", async () => {
  const { manager, runtime } = await titleFixture();
  try {
    manager.appendMessage(createUserMessage("帮我修复 TUI 标题没有生成的问题"));
    manager.appendMessage(
      createAssistantMessage([{ type: "text", text: "需要检查标题生成链路" }]),
    );
    const messagesBefore = manager.getMessages().length;
    const model = testModel();
    const titleArgs = JSON.stringify({ title: "修复 TUI 标题生成" });
    const provider = new ScriptedProvider(
      [model],
      [
        [
          { type: streamStart },
          {
            type: streamToolCall,
            toolCall: {
              id: "title-call",
              name: sessionTitleToolName,
              arguments: titleArgs,
            },
          },
          { type: streamDone, stopReason: "toolUse" },
        ],
        [
          { type: streamStart },
          { type: streamTextDelta, textDelta: "done" },
          { type: streamDone, stopReason: "stop" },
        ],
      ],
    );
    let projected = "";
    const name = await runtime.generateSessionTitle(undefined, {
      provider,
      providerName: "scripted",
      model,
      thinkingLevel: "high",
      maxTokens: 321,
      maxTokensSet: true,
      onTitle: (title) => {
        projected = title;
      },
    });
    assertEquals(name, "修复 TUI 标题生成");
    assertEquals(projected, name);
    const info = manager.getLatestSessionInfo();
    assertEquals(info?.name, name);
    assertEquals(info?.source, "auto");
    // The transient title agent never persists transcript content.
    assertEquals(manager.getMessages().length, messagesBefore);
    assertEquals(provider.params.length, 2);
    assertEquals(provider.params[0].thinkingLevel, "high");
    assertEquals(provider.params[0].maxTokens, 321);
    assertEquals(
      provider.params[0].tools?.map((tool) => tool.name),
      ["read", "ls", sessionTitleToolName],
    );

    // An existing title is never overwritten or replaced.
    const again = await runtime.generateSessionTitle(undefined, {
      provider,
      providerName: "scripted",
      model,
    });
    assertEquals(again, "");
    assertEquals(provider.params.length, 2);
    assertEquals(manager.getLatestSessionInfo()?.name, name);
  } finally {
    runtime.close();
    closeDatabases();
  }
});

test("GenerateSessionTitleReusesTheLocalActiveLease", async () => {
  const { manager, runtime } = await titleFixture();
  const sessionId = manager.getHeader()?.id ?? "";
  assert(sessionId !== "", "fixture must create a session header");
  const guard = acquireExecutionAdmission(manager.getSessionDir(), sessionId);
  try {
    manager.appendMessage(createUserMessage("给正在运行的会话生成标题"));
    const model = testModel();
    const provider = new ScriptedProvider(
      [model],
      [
        [
          { type: streamStart },
          {
            type: streamToolCall,
            toolCall: {
              id: "title-call",
              name: sessionTitleToolName,
              arguments: JSON.stringify({ title: "会话标题" }),
            },
          },
          { type: streamDone, stopReason: "toolUse" },
        ],
        [
          { type: streamStart },
          { type: streamTextDelta, textDelta: "done" },
          { type: streamDone, stopReason: "stop" },
        ],
      ],
    );
    const name = await runtime.generateSessionTitle(undefined, {
      provider,
      providerName: "scripted",
      model,
    });
    assertEquals(name, "会话标题");
    assertEquals(manager.getLatestSessionInfo()?.name, "会话标题");
  } finally {
    guard.release();
    runtime.close();
    closeDatabases();
  }
});

test("GenerateSessionTitleRejectsAssistantTextWithoutToolCall", async () => {
  const { manager, runtime } = await titleFixture();
  try {
    manager.appendMessage(createUserMessage("北京明天会下雨吗"));
    const model = testModel();
    const provider = new ScriptedProvider(
      [model],
      [
        [
          { type: streamStart },
          { type: streamTextDelta, textDelta: "北京明天会下雨吗" },
          { type: streamDone, stopReason: "stop" },
        ],
        [{ type: streamStart }, { type: streamDone, stopReason: "stop" }],
      ],
    );
    let failed = false;
    try {
      await runtime.generateSessionTitle(undefined, {
        provider,
        providerName: "scripted",
        model,
      });
    } catch {
      failed = true;
    }
    assert(failed, "assistant text without set_title must not be accepted");
    const info = manager.getLatestSessionInfo();
    assert(info === null || info.name === "", "no title should be persisted");
  } finally {
    runtime.close();
    closeDatabases();
  }
});

test("BuildAgentUsesNativeTitleOnceAndLeavesSessionUntitledWithoutOne", async () => {
  const { manager, runtime } = await titleFixture();
  try {
    const model = testModel({ id: "deepseek-flash", provider: "deepseek" });
    const provider = new ScriptedProvider(
      [model],
      [
        [
          { type: streamStart },
          { type: streamTextDelta, textDelta: "answer" },
          { type: streamDone, stopReason: "stop", title: "北京明天天气" },
        ],
      ],
    );
    provider.nativeTitle = true;
    const built = runtime.buildAgent({
      id: "title-test",
      provider,
      providerName: "deepseek",
      model,
      mode: "yolo",
    });
    for await (const event of built.run("北京明天会下雨吗")) {
      if (event.type === EVENT_RUN_FINISHED) {
        assertEquals(event.status, "success");
      }
    }
    assertEquals(provider.params[0].titleEnabled, true);
    const info = manager.getLatestSessionInfo();
    assertEquals(info?.name, "北京明天天气");
    assertEquals(info?.source, "auto");
  } finally {
    runtime.close();
    closeDatabases();
  }
});

test("SessionTitleToolNormalizesAndOnlyAcceptsOneTitle", () => {
  const tool = new SessionTitleTool();
  tool.execute({}, { title: '  "# 新标题 #"  ' });
  const [first, set] = tool.value();
  assertEquals(set, true);
  assertEquals(first, "新标题");
  tool.execute({}, { title: "另一个标题" });
  assertEquals(tool.value()[0], "新标题");
});
