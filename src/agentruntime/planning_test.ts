import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import * as path from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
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
  type ToolDefinition,
} from "../provider/mod.ts";
import { defaultSettings, type Settings } from "../config/settings.ts";
import { createManager } from "../session/manager.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { createRegistry } from "../tools/tool.ts";
import { attachSessionResources } from "./attach.ts";
import {
  EVENT_RUN_FINISHED,
  EVENT_TEXT_DELTA,
  EVENT_TOOL_EXECUTION_END,
} from "./events.ts";
import { type Agent } from "../agent/agent.ts";
import { type ExecutionRuntime } from "./execution.ts";
import { RUN_STATE_COMPLETED, RUN_STATE_RUNNING } from "./run_state.ts";
import { MODE_AGENT, MODE_OS, MODE_YOLO } from "./source.ts";
import { latestPlanVersion, planningRequest } from "./planning.ts";
import { test } from "#testing";

function testModel(): Model {
  return {
    id: "plan-model",
    name: "Plan Model",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
}

class ScriptedProvider implements Provider {
  readonly modelList: Model[];
  readonly responses: StreamEvent[][];
  readonly params: ChatParams[] = [];

  constructor(models: Model[], responses: StreamEvent[][]) {
    this.modelList = models;
    this.responses = responses;
  }

  async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    const index = this.params.length;
    this.params.push(params);
    const events = this.responses[index] ?? [
      { type: streamStart },
      { type: streamTextDelta, textDelta: "ok" },
      { type: streamDone, stopReason: "stop" },
    ];
    for (const event of events) yield event;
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
}

function textResponse(text: string): StreamEvent[] {
  return [
    { type: streamStart },
    { type: streamTextDelta, textDelta: text },
    { type: streamDone, stopReason: "stop" },
  ];
}

function toolNames(params: ChatParams | undefined): string[] {
  return (params?.tools ?? []).map((tool: ToolDefinition) => tool.name);
}

async function fixture(): Promise<{
  runtime: Awaited<ReturnType<typeof attachSessionResources>>;
  manager: ReturnType<typeof createManager>;
  workDir: string;
  cleanup: () => Promise<void>;
}> {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-plan-work-",
  });
  const root = await nodeRuntime.makeTempDir({ prefix: "opensac-plan-root-" });
  const manager = createManager(workDir, root);
  manager.init();
  const registry = createRegistry(workDir, createNoneSandbox());
  registry.registerDefaults();
  const runtime = await attachSessionResources({
    source: "tui",
    workDir,
    manager,
    registry,
    settings: defaultSettings(),
  });
  return {
    runtime,
    manager,
    workDir,
    cleanup: async () => {
      await nodeRuntime.remove(workDir, { recursive: true });
      await nodeRuntime.remove(root, { recursive: true });
    },
  };
}

async function runAgentText(agent: Agent, input: string): Promise<string> {
  let text = "";
  let terminal = false;
  for await (const event of agent.runWithUserMessage(
    createUserMessage(input),
  )) {
    if (event.type === EVENT_TEXT_DELTA) {
      text += event.textDelta ?? "";
    }
    if (event.type === EVENT_RUN_FINISHED) terminal = true;
  }
  assert(terminal, "run should terminate");
  return text;
}

test("plan version confirmation survives reload", async () => {
  const f = await fixture();
  try {
    const model = testModel();
    const provider = new ScriptedProvider(
      [model],
      Array.from({ length: 8 }, () =>
        textResponse("Inspect, change and verify."),
      ),
    );
    const run = async (
      mode: string,
      input: string,
      writable: boolean,
    ): Promise<string> => {
      const lead = f.runtime.buildAgent({
        provider,
        providerName: "scripted",
        model,
        settings: defaultSettings(),
        mode,
        allow: {},
      });
      lead.loadHistoryMessages(f.manager.getMessages());
      const streamed = await runAgentText(lead, input);
      f.manager.reload();
      const request = provider.params[provider.params.length - 1];
      const write = toolNames(request).includes("write");
      assertEquals(write, writable, `${mode} ${input} write tool`);
      const history = f.manager.getMessages();
      const version = history[history.length - 1].planVersion ?? "";
      assertEquals(
        latestPlanVersion(f.manager, undefined),
        version,
        "runtime projection matches latest response",
      );
      if (version !== "") {
        assertStringIncludes(
          streamed,
          `/plan execute ${version}`,
          "streamed footer carries persisted plan version",
        );
      }
      return version;
    };

    const first = await run(MODE_AGENT, "/plan inspect", false);
    const second = await run(MODE_AGENT, "revise the tests", false);
    assert(first !== "" && second !== "" && first !== second);
    const revised = await run(MODE_YOLO, `/plan execute ${second}`, false);
    assert(revised !== "" && revised !== second);
    await run(MODE_YOLO, `/plan execute ${revised}`, true);
    await run(MODE_YOLO, `/plan execute ${revised}`, false);
    await run(MODE_YOLO, `/plan execute ${first}`, false);
  } finally {
    await f.cleanup();
  }
});

test("plan policy and confirmation bind to current permissions", () => {
  const settings: Settings = defaultSettings();
  const cfg = {
    mode: MODE_YOLO,
    settings,
    allow: {},
    multiAgent: false,
    workflows: false,
  };
  const issued = planningRequest(
    [createUserMessage("/plan inspect")],
    cfg,
    undefined,
    false,
  );
  assert(issued.version !== "");
  assert(issued.policy !== "");
  assert(issued.readOnly);
  const plan = {
    role: "assistant",
    content: "Inspect changes",
    timestamp: new Date(),
    planVersion: issued.version,
    planPolicy: issued.policy,
    planMode: cfg.mode,
  };
  const confirm = createUserMessage(`/plan execute ${issued.version}`);
  const history = [plan, confirm];

  const confirmed = planningRequest(history, cfg, undefined, false);
  assertEquals(confirmed.readOnly, false);
  assertEquals(confirmed.confirmed, true);

  const replay = planningRequest(history, cfg, undefined, true);
  assertEquals(replay.readOnly, true);
  assertEquals(replay.confirmed, false);

  const oldSandbox = settings.sandbox ?? {
    enabled: false,
    level: "none",
    allowNetwork: false,
  };
  settings.sandbox = { ...oldSandbox, enabled: true };
  const changed = planningRequest(history, cfg, undefined, false);
  assertEquals(changed.readOnly, true);
  assert(changed.confirmed === false);

  cfg.mode = MODE_OS;
  const osPlan = planningRequest(
    [createUserMessage("/plan inspect")],
    cfg,
    undefined,
    false,
  );
  assertEquals(osPlan.readOnly, true);
  assertStringIncludes(osPlan.prompt, "No read-only shell");
});

test("latest plan version uses a completed durable assistant response", async () => {
  const f = await fixture();
  try {
    f.manager.appendMessage(createUserMessage("/plan inspect"));
    const answer = createAssistantMessage([
      { type: "text", text: "Inspect changes" },
    ]);
    answer.planVersion = "current";
    answer.timestamp = new Date(Date.now() + 1000);
    const execution = {
      durable: {
        id: "run-1",
        sessionId: f.manager.getHeader()!.id,
        assistantMessage: answer,
      },
      state: RUN_STATE_RUNNING,
      finished: false,
    } as unknown as ExecutionRuntime;
    assertEquals(latestPlanVersion(f.manager, execution), "");
    const mutable = execution as unknown as {
      state: string;
      finished: boolean;
      durable: { sessionId: string; assistantMessage: typeof answer };
    };
    mutable.finished = true;
    mutable.state = RUN_STATE_COMPLETED;
    assertEquals(latestPlanVersion(f.manager, execution), "current");
    const end = createUserMessage("/plan end");
    end.timestamp = new Date(answer.timestamp.getTime() + 1000);
    f.manager.appendMessage(end);
    assertEquals(latestPlanVersion(f.manager, execution), "");
  } finally {
    await f.cleanup();
  }
});

test("planning replay cannot reauthorize execution", async () => {
  const f = await fixture();
  try {
    const model = testModel();
    const provider = new ScriptedProvider(
      [model],
      [textResponse("Inspect changes"), textResponse("Should not execute")],
    );
    const lead = f.runtime.buildAgent({
      provider,
      providerName: "scripted",
      model,
      settings: defaultSettings(),
      mode: MODE_YOLO,
      allow: {},
    });
    await runAgentText(lead, "/plan inspect");
    const history = f.manager.getMessages();
    const version = history[history.length - 1].planVersion ?? "";
    assert(version !== "");
    f.manager.appendMessage(createUserMessage(`/plan execute ${version}`));
    lead.loadHistoryMessages(f.manager.getMessages());
    for await (const _event of lead.runWithLoadedHistory()) {
      // drain
    }
    const lastRequest = provider.params[provider.params.length - 1];
    assertEquals(toolNames(lastRequest).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("plan mode remains read-only until exit and filters write", async () => {
  const f = await fixture();
  try {
    const model = testModel();
    const provider = new ScriptedProvider(
      [model],
      [
        [
          { type: streamStart },
          {
            type: streamToolCall,
            toolCall: {
              id: "write",
              name: "write",
              arguments: JSON.stringify({
                path: "forbidden.txt",
                content: "bad",
              }),
            },
          },
          { type: streamDone, stopReason: "toolUse" },
        ],
        textResponse("plan"),
        textResponse("next"),
        textResponse("ended"),
        textResponse("normal"),
      ],
    );
    const lead = f.runtime.buildAgent({
      provider,
      providerName: "scripted",
      model,
      settings: defaultSettings(),
      mode: MODE_YOLO,
      allow: {},
    });
    for (const input of ["/plan inspect", "next", "/plan end", "normal"]) {
      await runAgentText(lead, input);
      f.manager.reload();
    }
    let exists = true;
    try {
      nodeRuntime.statSync(path.join(f.workDir, "forbidden.txt"));
    } catch {
      exists = false;
    }
    assertEquals(exists, false);
    const providerCalls = provider.params.length;
    for (let index = 0; index < providerCalls; index++) {
      const write = toolNames(provider.params[index]).includes("write");
      assertEquals(write, index === providerCalls - 1, `request ${index}`);
    }
  } finally {
    await f.cleanup();
  }
});

test("background planning guards continuation tools", async () => {
  const f = await fixture();
  try {
    const model = testModel();
    const provider = new ScriptedProvider([model], [textResponse("plan")]);
    const lead = f.runtime.buildAgent({
      provider,
      providerName: "scripted",
      model,
      settings: defaultSettings(),
      mode: MODE_YOLO,
      allow: {},
    });
    lead.buildBackgroundChatParams("run", createUserMessage("/plan inspect"));
    const continuation = lead.buildBackgroundContinuationParams("run:next");
    assertEquals(toolNames(continuation).includes("write"), false);
    let blocked = false;
    for await (const event of lead.executeBackgroundToolCall(
      undefined,
      {
        id: "write",
        name: "write",
        arguments: JSON.stringify({
          path: "forbidden.txt",
          content: "bad",
        }),
      },
      "run:next",
    )) {
      if (
        event.type === EVENT_TOOL_EXECUTION_END &&
        event.toolError !== undefined
      ) {
        blocked = true;
      }
    }
    let exists = true;
    try {
      nodeRuntime.statSync(path.join(f.workDir, "forbidden.txt"));
    } catch {
      exists = false;
    }
    assertEquals(blocked, true);
    assertEquals(exists, false);
  } finally {
    await f.cleanup();
  }
});
