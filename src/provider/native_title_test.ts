import { assertEquals } from "../compat/assert.ts";
import { supportsNativeTitleBaseURL } from "./provider.ts";
import {
  decodeOpenAIStreamChunk,
  toWireChatRequest,
} from "./openai/provider.ts";
import {
  buildResponsesRequest,
  decodeResponsesCompletedObject,
  type ResponsesProviderHost,
} from "./openai/responses.ts";
import { decodeAnthropicStreamEvent } from "./anthropic/provider.ts";
import {
  type ChatParams,
  type Message,
  type Model,
  thinkingOff,
} from "./types.ts";
import { test } from "#testing";

const model: Model = {
  id: "deepseek-chat",
  name: "DeepSeek Chat",
  provider: "deepseek",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};

function params(overrides: Partial<ChatParams> = {}): ChatParams {
  return {
    messages: [
      { role: "user", content: "hi", timestamp: new Date() } as Message,
    ],
    systemPrompt: "",
    thinkingLevel: thinkingOff,
    maxTokens: 16,
    modelId: model.id,
    ...overrides,
  };
}

test("supportsNativeTitleBaseURL only targets DeepSeek endpoints", () => {
  assertEquals(supportsNativeTitleBaseURL("https://api.deepseek.com/v1"), true);
  assertEquals(supportsNativeTitleBaseURL("https://API.DEEPSEEK.COM"), true);
  assertEquals(supportsNativeTitleBaseURL("https://api.openai.com/v1"), false);
});

test("OpenAI chat requests opt into title and decode title deltas", () => {
  const body = toWireChatRequest({
    model: model.id,
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    title: { enabled: true },
  });
  assertEquals(body["title"], { enabled: true });
  const chunk = decodeOpenAIStreamChunk(
    JSON.stringify({
      choices: [{ delta: { title: "标题" }, finish_reason: "stop" }],
    }),
  );
  assertEquals(chunk?.choices?.[0]?.delta?.title, "标题");
});

test("Responses requests opt into title and decode completed titles", () => {
  const host = {
    apiKey: "key",
    baseURL: "https://api.deepseek.com/v1",
    client: { fetch: () => Promise.reject(new Error("unused")) },
    disableReasoning: false,
    responsesConfig: { promptCacheEnabled: false, background: false },
    models: () => [model],
    getModel: () => model,
    thinkingFormatForModel: () => "deepseek",
    maxImagesPerRequestForRequest: () => 0,
    supportsImageDetail: () => false,
  } as unknown as ResponsesProviderHost;
  const req = buildResponsesRequest(
    host,
    params({ titleEnabled: true }),
    model.id,
    model,
    true,
    false,
  );
  assertEquals(req.title, { enabled: true });
  const completed = decodeResponsesCompletedObject({
    status: "completed",
    title: "响应标题",
  });
  assertEquals(completed?.title, "响应标题");
});

test("Anthropic message_delta decodes the native title", () => {
  const event = decodeAnthropicStreamEvent(
    JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn", title: "消息标题" },
    }),
  );
  assertEquals(event?.delta?.title, "消息标题");
});
