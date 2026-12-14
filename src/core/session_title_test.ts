import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assertEquals } from "../compat/assert.ts";
import { defaultSettings } from "../config/settings.ts";
import {
  type ChatParams,
  type Model,
  streamDone,
  streamStart,
  streamTextDelta,
  streamToolCall,
  type StreamEvent,
} from "../provider/types.ts";
import { type Provider } from "../provider/provider.ts";
import { SOURCE_TUI } from "../agentruntime/source.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";

const model: Model = {
  id: "title-model",
  name: "Title Model",
  provider: "scripted",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};

class TitleProvider implements Provider {
  calls: ChatParams[] = [];

  async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    const index = this.calls.length;
    this.calls.push(params);
    if (index === 0) {
      yield { type: streamStart };
      yield { type: streamTextDelta, textDelta: "answer" };
      yield { type: streamDone, stopReason: "stop" };
      return;
    }
    if (index === 1) {
      yield { type: streamStart };
      yield {
        type: streamToolCall,
        toolCall: {
          id: "title-call",
          name: "set_title",
          arguments: JSON.stringify({ title: "修复会话标题" }),
        },
      };
      yield { type: streamDone, stopReason: "toolUse" };
      return;
    }
    yield { type: streamStart };
    yield { type: streamDone, stopReason: "stop" };
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "openai-chat";
  }

  models(): Model[] {
    return [model];
  }

  getModel(_id: string): Model | undefined {
    return model;
  }
}

test("a successful Core Run generates a persisted title without blocking completion", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-title-",
  });
  try {
    const settings = defaultSettings();
    const provider = new TitleProvider();
    const host = await createCoreRuntimeHost({
      source: SOURCE_TUI,
      workDir,
      settings,
      providerName: "scripted",
      modelID: model.id,
      dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
        provider,
        model,
      })),
    });
    try {
      const session = await host.createSession({ workDir });
      const first = await host.prompt({
        sessionId: session.sessionId,
        text: "帮我修复会话标题",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        first.runId,
      )) {
        // drain through the terminal event; the title request is detached
      }
      let title = "";
      for (let attempt = 0; attempt < 50; attempt++) {
        const entries = await host.listPersistedSessions({ workDir });
        const listed = entries.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        title = listed?.title ?? "";
        if (title !== "") {
          assertEquals(listed?.execution?.state, "idle");
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEquals(title, "修复会话标题");
      assertEquals(provider.calls.length, 3);
      assertEquals(
        provider.calls[1].tools?.map((tool) => tool.name),
        ["read", "ls", "set_title"],
      );
    } finally {
      await host.close();
    }
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

class NativeTitleProvider extends TitleProvider {
  override async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    this.calls.push(params);
    yield { type: streamStart };
    yield { type: streamTextDelta, textDelta: "answer" };
    yield { type: streamDone, stopReason: "stop", title: "原生会话标题" };
  }

  supportsNativeTitle(): boolean {
    return true;
  }
}

test("a DeepSeek-style native title is persisted by the Core Run", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-native-title-",
  });
  try {
    const settings = defaultSettings();
    const provider = new NativeTitleProvider();
    const host = await createCoreRuntimeHost({
      source: SOURCE_TUI,
      workDir,
      settings,
      providerName: "scripted",
      modelID: model.id,
      dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
        provider,
        model,
      })),
    });
    try {
      const session = await host.createSession({ workDir });
      const run = await host.prompt({
        sessionId: session.sessionId,
        text: "北京明天会下雨吗",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        run.runId,
      )) {
        // drain
      }
      assertEquals(provider.calls[0].titleEnabled, true);
      const entries = await host.listPersistedSessions({ workDir });
      const listed = entries.find(
        (entry) => entry.sessionId === session.sessionId,
      );
      assertEquals(listed?.title, "原生会话标题");
    } finally {
      await host.close();
    }
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});
