import { assertEquals } from "../../compat/assert.ts";
import {
  conversation,
  EmptyTitleError,
  Generator,
  maxTitleContextMessages,
  maxTitleMessageRunes,
  maxTitleOutputTokens,
  maxTitleRunes,
  normalizeTitle,
  titlePrompt,
} from "./title.ts";
import {
  type ChatParams,
  createUserMessage,
  createSystemInjectedUserMessage,
  type Model,
  type Provider,
  streamError,
  type StreamEvent,
  streamTextDelta,
} from "../../provider/mod.ts";
import { test } from "#testing";

class RecordingProvider implements Provider {
  params?: ChatParams;
  events: StreamEvent[];

  constructor(events: StreamEvent[]) {
    this.events = events;
  }

  chat(params: ChatParams): AsyncIterable<StreamEvent> {
    this.params = params;
    const events = this.events;
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          yield event;
        }
      },
    };
  }

  name(): string {
    return "test";
  }

  api(): string {
    return "test-api";
  }

  models(): Model[] {
    return [{ id: "model" } as Model];
  }

  getModel(id: string): Model {
    return { id } as Model;
  }
}

test("GeneratorUsesCommonProviderInterfaceAndNormalizes", async () => {
  const p = new RecordingProvider([
    { type: streamTextDelta, textDelta: '  "修复登录问题\n' },
    { type: streamTextDelta, textDelta: '并补充测试"  ' },
  ]);
  const name = await new Generator({
    provider: p,
    model: { id: "model" } as Model,
  }).generate([createUserMessage("请修复登录")]);
  assertEquals(name, "修复登录问题 并补充测试");
  assertEquals(p.params?.modelId, "model");
  assertEquals(p.params?.messages.length, 2);
});

test("GeneratorFallsBackWhenProviderFails", async () => {
  const p = new RecordingProvider([
    { type: streamError, error: new Error("provider down") },
  ]);
  const name = await new Generator({
    provider: p,
    model: { id: "model" } as Model,
  }).generate([createUserMessage("hi")]);
  assertEquals(name, "hi");
});

test("NormalizeLimitsUnicodeTitle", () => {
  const got = normalizeTitle("###" + "界" + "界".repeat(50));
  assertEquals([...got].length, maxTitleRunes);
});

test("GenerateModel rejects an empty model response instead of falling back", async () => {
  const p = new RecordingProvider([]);
  let err: unknown;
  try {
    await new Generator({
      provider: p,
      model: { id: "model" } as Model,
    }).generateModel([createUserMessage("北京明天会下雨吗")]);
  } catch (caught) {
    err = caught;
  }
  assertEquals(err instanceof EmptyTitleError, true);
});

test("ConversationBoundsContextAndOmitsInjectedOrToolMessages", () => {
  const messages = [
    createSystemInjectedUserMessage("injected"),
    createUserMessage("最初的问题" + "长".repeat(maxTitleMessageRunes)),
    ...Array.from({ length: maxTitleContextMessages + 5 }, (_, index) => ({
      role: index % 2 === 0 ? "assistant" : "user",
      content: `message-${index}`,
      timestamp: new Date(),
    })),
    { role: "toolResult", content: "tool output", timestamp: new Date() },
  ];
  const bounded = conversation(messages);
  assertEquals(bounded.length, maxTitleContextMessages);
  assertEquals(bounded[0].role, "user");
  assertEquals(
    [...(bounded[0].content ?? "")].length,
    maxTitleMessageRunes + 1,
  );
  assertEquals(
    bounded.some((message) => message.role === "toolResult"),
    false,
  );
});

test("Generator bounds title request and uses strict output budget", async () => {
  const p = new RecordingProvider([
    { type: streamTextDelta, textDelta: "标题" },
  ]);
  await new Generator({
    provider: p,
    model: { id: "model" } as Model,
  }).generateModel([createUserMessage("问题")]);
  assertEquals(p.params?.maxTokens, maxTitleOutputTokens);
  assertEquals(p.params?.thinkingLevel, "off");
  assertEquals(p.params?.messages.at(-1)?.content, titlePrompt);
});

test("NormalizePreservesTitleLettersAndFlattensControls", () => {
  assertEquals(normalizeTitle("\ttitle\n"), "title");
  assertEquals(normalizeTitle("### title ###"), "title");
  assertEquals(normalizeTitle('"title"'), "title");
  assertEquals(normalizeTitle(" test "), "test");
  assertEquals(normalizeTitle("#title#"), "title");
});
