//
// Go's httptest-based mock client is replaced by an injected fetch client
// (see test_helpers.ts) that returns prepared Response objects.

import { assert, assertEquals } from "../../compat/assert.ts";
import {
  cacheInfo,
  type ChatParams,
  createToolResultMessage,
  createUserMessage,
  type Message,
  type Model,
  parameterReasoningEffort,
  type ParameterFallback,
  streamDone,
  streamError,
  type StreamEvent,
  streamRetry,
  streamTextDelta,
  streamToolCall,
  thinkingHigh,
  type ThinkingLevel,
  thinkingLow,
  thinkingMax,
  thinkingMedium,
  thinkingMinimal,
  thinkingOff,
  thinkingXHigh,
} from "../types.ts";
import {
  deepseekReasoningEffort,
  deepSeekV41ReasoningEffort,
  doubaoSeedReasoningEffort,
  glmReasoningEffort,
  isDoubaoSeedModel,
  isGLMModel,
  isKimiModel,
  isMiMoModel,
  isQwenModel,
  kimiReasoningEffort,
  normalizeToolResultSequence,
  type OpenAIChatRequest,
  Provider,
  qwenThinkingBudget,
} from "./provider.ts";
import {
  chatAndCollect,
  createMockOpenAIProvider,
  decodeBody,
  dummyClient,
  errorAfterStream,
  mockClient,
  mustUsage,
} from "./test_helpers.ts";
import { createOpenAIProvider } from "./provider.ts";
import { test } from "#testing";

function model(id: string, extra: Partial<Model> = {}): Model {
  return {
    id,
    name: id,
    provider: "openai",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
    ...extra,
  };
}

function params(overrides: Partial<ChatParams> = {}): ChatParams {
  return {
    messages: [],
    systemPrompt: "",
    thinkingLevel: "",
    maxTokens: 0,
    modelId: "",
    ...overrides,
  };
}

function createAssistantToolCall(contents: Message["contents"]): Message {
  return { role: "assistant", contents, timestamp: new Date() };
}

// ─── retries ─────────────────────────────────────────────────────────────────

test("OpenAIRetriesEarlyStreamReadError", async () => {
  const streamErr = new Error(
    "read tcp 192.168.1.143:44252-180.76.199.86:443: read: connection reset by peer",
  );
  let attempts = 0;
  const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
    model("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = mockClient(() => {
    attempts++;
    if (attempts === 1) {
      return new Response(errorAfterStream("", streamErr), { status: 200 });
    }
    return new Response("data: [DONE]\n", { status: 200 });
  });

  const events = await chatAndCollect(
    p,
    params({
      messages: [createUserMessage("hi")],
    }),
  );
  assertEquals(attempts, 2);
  let retryEvent: StreamEvent | undefined;
  let sawDone = false;
  for (const e of events) {
    if (e.type === streamRetry) retryEvent = e;
    else if (e.type === streamDone) sawDone = true;
    else if (e.type === streamError) {
      throw new Error(`unexpected error ${e.error}`);
    }
  }
  assert(retryEvent !== undefined);
  assertEquals(retryEvent!.retryAttempt, 1);
  assertEquals(retryEvent!.retryMaxAttempts, 1);
  assertEquals(retryEvent!.retryMax, 1);
  assertEquals(retryEvent!.retryAfterMs, 1);
  assert(sawDone);
});

test("OpenAIRetriesGeneric4xxResponse", async () => {
  let attempts = 0;
  const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
    model("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = mockClient(() => {
    attempts++;
    if (attempts === 1) {
      return new Response(
        `{"error":{"message":"temporary compatibility failure"}}`,
        { status: 400 },
      );
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"recovered"}}]}\ndata: [DONE]\n',
      { status: 200 },
    );
  });

  const events = await chatAndCollect(
    p,
    params({
      messages: [createUserMessage("hi")],
    }),
  );
  assertEquals(attempts, 2);
  let sawRetry = false;
  let sawText = false;
  let sawDone = false;
  for (const event of events) {
    if (event.type === streamRetry) sawRetry = true;
    else if (event.type === streamTextDelta) {
      sawText = sawText || event.textDelta === "recovered";
    } else if (event.type === streamDone) sawDone = true;
    else if (event.type === streamError) {
      throw new Error(`unexpected error ${event.error}`);
    }
  }
  assert(sawRetry && sawText && sawDone);
});

test("OpenAIPreservesFinal4xxDiagnosticAfterRetries", async () => {
  let attempts = 0;
  const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
    model("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = mockClient(() => {
    attempts++;
    return new Response(
      `{"error":{"message":"invalid tool sequence","request_id":"req_400"}}`,
      { status: 400 },
    );
  });
  const events = await chatAndCollect(
    p,
    params({
      messages: [createUserMessage("hi")],
    }),
  );
  assertEquals(attempts, 2);
  for (const event of events) {
    if (event.type === streamError) {
      const text = event.error?.message ?? "";
      assert(text.includes("API error 400"));
      assert(text.includes("invalid tool sequence"));
      return;
    }
  }
  throw new Error("expected final provider error");
});

test("OpenAIDoesNotRetryStreamReadErrorAfterVisibleOutput", async () => {
  const streamErr = new Error(
    "stream error: stream ID 19; INTERNAL_ERROR; received from peer",
  );
  let attempts = 0;
  const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
    model("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = mockClient(() => {
    attempts++;
    return new Response(
      errorAfterStream(
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n',
        streamErr,
      ),
      { status: 200 },
    );
  });
  const events = await chatAndCollect(
    p,
    params({
      messages: [createUserMessage("hi")],
    }),
  );
  assertEquals(attempts, 1);
  let sawText = false;
  let sawError = false;
  for (const e of events) {
    if (e.type === streamTextDelta) {
      if (e.textDelta === "hello") sawText = true;
    } else if (e.type === streamRetry) {
      throw new Error("unexpected retry after visible output");
    } else if (e.type === streamError) {
      sawError = true;
      assert((e.error?.message ?? "").includes("INTERNAL_ERROR"));
    }
  }
  assert(sawText);
  assert(sawError);
});

// ─── convertMessages ─────────────────────────────────────────────────────────

test("ConvertMessagesToolResultUsesTextContents", () => {
  const p = new Provider(
    "openai",
    "",
    "https://api.test/v1",
    [],
    dummyClient(),
  );
  const messages = p.convertMessages(
    params({
      messages: [
        {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "bash",
          contents: [
            {
              type: "text",
              text: "bash output from content block",
              cache_control: { type: "ephemeral" },
            },
          ],
          timestamp: new Date(),
        },
      ],
    }),
    false,
  );
  assertEquals(messages.length, 1);
  assertEquals(messages[0].role, "tool");
  assertEquals(messages[0].tool_call_id, "call_1");
  assertEquals(messages[0].name, "bash");
  assertEquals(messages[0].content, "bash output from content block");
});

test("ConvertMessagesToolResultIncludesKimiToolName", () => {
  const p = new Provider(
    "openai",
    "",
    "https://api.test/v1",
    [],
    dummyClient(),
  );
  const messages = p.convertMessages(
    params({
      messages: [
        createAssistantToolCall([
          {
            type: "toolCall",
            toolCall: {
              id: "read:2",
              name: "read",
              arguments: { path: "main.go" },
            },
          },
        ]),
        {
          role: "toolResult",
          toolCallId: "read:2",
          toolName: "read",
          content: "ok",
          timestamp: new Date(),
        },
      ],
    }),
    false,
  );
  assertEquals(messages.length, 2);
  assertEquals(messages[0].tool_calls?.length, 1);
  assertEquals(messages[1].role, "tool");
  assertEquals(messages[1].tool_call_id, "read:2");
  assertEquals(messages[1].name, "read");
});

test("ConvertMessagesImageDetailForOfficialProviders", async (t) => {
  const tests = [
    {
      name: "openai detail",
      baseURL: "https://api.openai.com/v1",
      detail: "detail",
      want: "high",
    },
    {
      name: "xai fast",
      baseURL: "https://api.x.ai/v1",
      detail: "fast",
      want: "low",
    },
    {
      name: "spoofed openai domain omitted",
      baseURL: "https://api.openai.com.example/v1",
      detail: "detail",
      want: "",
    },
    {
      name: "compatible gateway omitted",
      baseURL: "https://openrouter.ai/api/v1",
      detail: "detail",
      want: "",
    },
  ];
  for (const tt of tests) {
    await t.step(tt.name, () => {
      const p = new Provider("openai", "", tt.baseURL, [], dummyClient());
      const messages = p.convertMessages(
        params({
          messages: [
            {
              role: "user",
              contents: [
                {
                  type: "image",
                  image: {
                    mimeType: "image/png",
                    data: "abc123",
                    detail: tt.detail,
                  },
                },
              ],
              timestamp: new Date(),
            },
          ],
        }),
        false,
      );
      assertEquals(messages.length, 1);
      const blocks = messages[0].content as Array<Record<string, unknown>>;
      assertEquals(blocks.length, 1);
      const imageUrl = blocks[0].image_url as { detail?: string };
      assertEquals(imageUrl.detail ?? "", tt.want);
    });
  }
});

function imageMessages(count: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      role: "user",
      contents: [
        {
          type: "image",
          image: { mimeType: "image/png", data: `image-${i}` },
        },
      ],
      timestamp: new Date(),
    });
  }
  return out;
}

function countImages(
  messages: ReturnType<Provider["convertMessages"]>,
): number {
  let imageCount = 0;
  for (const msg of messages) {
    const blocks = msg.content;
    if (Array.isArray(blocks)) {
      for (const block of blocks as Array<Record<string, unknown>>) {
        if (block.type === "image_url") imageCount++;
      }
    }
  }
  return imageCount;
}

test("ConvertMessagesLimitsHistoricalImagesForMoark", () => {
  const input = imageMessages(6);
  const p = createOpenAIProvider("key", "https://api.moark.com/v1", []);
  const got = p.convertMessages(params({ messages: input }), false);
  assertEquals(got.length, input.length);
  assertEquals(countImages(got), 5);
  assertEquals(got[0].content, "[image omitted: provider image limit]");
});

test("ConvertMessagesDoesNotLimitImagesForOtherGateways", () => {
  const input = imageMessages(6);
  const p = createOpenAIProvider("key", "https://api.example.test/v1", []);
  const got = p.convertMessages(params({ messages: input }), false);
  assertEquals(countImages(got), 6);
});

test("ConvertMessagesUsesConfiguredImageLimit", () => {
  const input = imageMessages(4);
  const p = createOpenAIProvider("key", "https://api.example.test/v1", []);
  p.setMaxImagesPerRequest(2);
  assertEquals(
    countImages(p.convertMessages(params({ messages: input }), false)),
    2,
  );
  p.setMaxImagesPerRequest(-1);
  assertEquals(
    countImages(p.convertMessages(params({ messages: input }), false)),
    4,
  );
});

// ─── headers / requests ──────────────────────────────────────────────────────

test("OpenAICustomHeaders", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [model("gpt-test")],
    "data: [DONE]\n",
    (req) => {
      assertEquals(req.headers.get("X-Custom-Header"), "custom-value");
      assertEquals(req.headers.get("Authorization"), "Bearer override-key");
    },
  );
  p.setHeaders({
    "X-Custom-Header": "custom-value",
    Authorization: "Bearer override-key",
  });
  await chatAndCollect(
    p,
    params({
      modelId: "gpt-test",
      messages: [createUserMessage("hi")],
    }),
  );
});

test("OpenAIChatParallelToolCallsRequest", async (t) => {
  const tests = [
    {
      name: "defaults enabled when function tools are present",
      compat: undefined,
      responseValue: undefined,
      want: true,
    },
    {
      name: "response option overrides default",
      compat: undefined,
      responseValue: false,
      want: false,
    },
    {
      name: "compatibility flag omits unsupported field",
      compat: { supportsParallelToolCalls: false },
      responseValue: undefined,
      want: undefined,
    },
  ];
  for (const tt of tests) {
    await t.step(tt.name, async () => {
      const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
        model("chat-test", { compat: tt.compat }),
      ]);
      let body = "";
      p.client = mockClient((req) => {
        body = req.body;
        return new Response("data: [DONE]\n", { status: 200 });
      });
      const chatParams = params({
        modelId: "chat-test",
        messages: [createUserMessage("use the tool")],
        tools: [
          {
            name: "read",
            description: "",
            parameters: { type: "object" },
          },
        ],
      });
      if (tt.responseValue !== undefined) {
        chatParams.responseOptions = { parallelTools: tt.responseValue };
      }
      await chatAndCollect(p, chatParams);
      const raw = JSON.parse(body) as Record<string, unknown>;
      const present = "parallel_tool_calls" in raw;
      if (tt.want === undefined) {
        assert(!present);
      } else {
        assert(present);
        assertEquals(raw["parallel_tool_calls"], tt.want);
      }
    });
  }
});

test("OpenAIChatParsesMultipleToolCalls", async () => {
  const toolChunk = (
    index: number,
    id: string,
    name: string,
    args: string,
  ): string => {
    return (
      "data: " +
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index,
                  id,
                  type: "function",
                  function: { name, arguments: args },
                },
              ],
            },
          },
        ],
      })
    );
  };
  const sse =
    [
      toolChunk(0, "call_0", "read", `{"path":"a`),
      toolChunk(1, "call_1", "read", `{"path":"b`),
      toolChunk(0, "", "", `"}`),
      toolChunk(1, "", "", `"}`),
      "data: [DONE]",
    ].join("\n") + "\n";
  const { provider: p } = createMockOpenAIProvider([model("chat-test")], sse);
  const events = await chatAndCollect(
    p,
    params({
      modelId: "chat-test",
      messages: [createUserMessage("read both files")],
    }),
  );
  const calls = events
    .filter((e) => e.type === streamToolCall)
    .map((e) => e.toolCall!);
  assertEquals(calls.length, 2);
  assertEquals(calls[0].id, "call_0");
  assertEquals(calls[0].name, "read");
  assertEquals(JSON.stringify(calls[0].arguments), `{"path":"a"}`);
  assertEquals(calls[1].id, "call_1");
  assertEquals(JSON.stringify(calls[1].arguments), `{"path":"b"}`);
});

// ─── thinking helpers ────────────────────────────────────────────────────────

test("OpenAIKimiThinkingEffort", () => {
  const cases: Array<[ThinkingLevel, string]> = [
    [thinkingMinimal, "low"],
    [thinkingLow, "low"],
    [thinkingMedium, "high"],
    [thinkingHigh, "high"],
    [thinkingXHigh, "max"],
  ];
  for (const [level, want] of cases) {
    assertEquals(kimiReasoningEffort(level), want);
  }
});

test("DeepSeekReasoningEffort", () => {
  assertEquals(deepseekReasoningEffort(thinkingMinimal), "low");
  assertEquals(deepseekReasoningEffort(thinkingLow), "low");
  assertEquals(deepseekReasoningEffort(thinkingMedium), "high");
  assertEquals(deepseekReasoningEffort(thinkingHigh), "high");
  assertEquals(deepseekReasoningEffort(thinkingXHigh), "high");
  assertEquals(deepseekReasoningEffort(thinkingMax), "max");
});

test("DoubaoSeedReasoningEffort", () => {
  assertEquals(doubaoSeedReasoningEffort(thinkingMinimal), "minimal");
  assertEquals(doubaoSeedReasoningEffort(thinkingLow), "low");
  assertEquals(doubaoSeedReasoningEffort(thinkingMedium), "medium");
  assertEquals(doubaoSeedReasoningEffort(thinkingHigh), "high");
  assertEquals(doubaoSeedReasoningEffort(thinkingXHigh), "high");
  assertEquals(doubaoSeedReasoningEffort(thinkingOff), "");
});

test("IsDoubaoSeedModel", () => {
  assertEquals(isDoubaoSeedModel("doubao-seed-2.1-turbo"), true);
  assertEquals(isDoubaoSeedModel("doubao-seed-2-1-turbo-260628"), true);
  assertEquals(isDoubaoSeedModel("doubao-seed-evolving"), true);
  assertEquals(isDoubaoSeedModel("doubao-seed-2-0-lite"), false);
  assertEquals(isDoubaoSeedModel("deepseek-v4-pro"), false);
});

test("QwenThinkingBudget", () => {
  assertEquals(qwenThinkingBudget(thinkingMinimal), 500);
  assertEquals(qwenThinkingBudget(thinkingLow), 500);
  assertEquals(qwenThinkingBudget(thinkingMedium), 4096);
  assertEquals(qwenThinkingBudget(thinkingHigh), 4096);
  assertEquals(qwenThinkingBudget(thinkingXHigh), 10240);
});

test("IsQwenModel", () => {
  for (const id of [
    "qwen3.6-flash",
    "qwen3.6-plus",
    "qwen3.7-plus",
    "qwen3.7-max",
    "qwen3.8-max-preview",
    "qwen/qwen3.7-plus",
    "Qwen3.6-Max",
  ]) {
    assertEquals(isQwenModel(id), true);
  }
  for (const id of [
    "qwen3-coder-plus",
    "qwen3-max-2026-01-23",
    "qwen2.5-72b",
    "deepseek-v4-flash",
    "glm-5",
  ]) {
    assertEquals(isQwenModel(id), false);
  }
});

test("OpenAIThinkingFormatDeepSeekAutoDetect", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [model("deepseek-test", { reasoning: true })],
    "data: [DONE]\n",
  );
  p.baseURL = p.baseURL + "/deepseek";
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "deepseek-test",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingXHigh,
    }),
  );
  const req = JSON.parse(body) as OpenAIChatRequest;
  assertEquals(req.thinking?.type, "enabled");
  assertEquals(req.reasoning_effort, "high");
});

test("OpenAIThinkingFormatDeepSeekHighEffort", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [model("deepseek-v4-flash", { reasoning: true })],
    "data: [DONE]\n",
  );
  p.baseURL = p.baseURL + "/deepseek";
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "deepseek-v4-flash",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    }),
  );
  const req = JSON.parse(body) as OpenAIChatRequest;
  assertEquals(req.thinking?.type, "enabled");
  assertEquals(req.reasoning_effort, "high");
});

async function captureChatRequest(
  models: Model[],
  baseURLSuffix: string,
  thinkingLevel: ThinkingLevel,
  format = "",
): Promise<OpenAIChatRequest> {
  const { provider: p } = createMockOpenAIProvider(models, "data: [DONE]\n");
  p.baseURL = p.baseURL + baseURLSuffix;
  if (format !== "") p.setThinkingFormat(format);
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: models[0].id,
      messages: [createUserMessage("hi")],
      thinkingLevel,
    }),
  );
  return JSON.parse(body) as OpenAIChatRequest;
}

test("OpenAIThinkingFormatDeepSeekOffSendsDisabled", async () => {
  const req = await captureChatRequest(
    [model("deepseek-test", { reasoning: true })],
    "/deepseek",
    thinkingOff,
  );
  assertEquals(req.thinking?.type, "disabled");
  assertEquals(req.reasoning_effort, undefined);
});

test("OpenAIThinkingOnlyOffSendsDisabled", async () => {
  const req = await captureChatRequest(
    [model("thinking-only-model", { reasoning: true })],
    "",
    thinkingOff,
    "thinking-only",
  );
  assertEquals(req.thinking?.type, "disabled");
  assertEquals(req.reasoning_effort, undefined);
});

test("OpenAIThinkingFormatDeepSeekV41OffSendsNone", async () => {
  const req = await captureChatRequest(
    [model("deepseek-v4.1-flash", { reasoning: true })],
    "",
    thinkingOff,
  );
  assertEquals(req.reasoning_effort, "none");
  assertEquals(req.thinking, undefined);
});

test("OpenAIThinkingFormatDeepSeekV41EffortScale", async () => {
  const cases: Array<[ThinkingLevel, string]> = [
    [thinkingMinimal, "minimal"],
    [thinkingLow, "low"],
    [thinkingMedium, "medium"],
    [thinkingHigh, "high"],
    [thinkingXHigh, "xhigh"],
    [thinkingMax, "max"],
  ];
  for (const [level, want] of cases) {
    assertEquals(deepSeekV41ReasoningEffort(level), want);
  }
  assertEquals(deepSeekV41ReasoningEffort(""), "medium");
});

test("OpenAIThinkingFormatQwenOffSendsDisabled", async () => {
  const req = await captureChatRequest(
    [model("qwen3.5-flash", { reasoning: true })],
    "",
    thinkingOff,
  );
  assertEquals(req.enable_thinking, false);
  assertEquals(req.thinking, undefined);
});

test("OpenAIThinkingFormatGLMEffortAndOff", async () => {
  const enabled = await captureChatRequest(
    [model("glm-5.3-flash", { reasoning: true })],
    "",
    thinkingMedium,
  );
  assertEquals(enabled.thinking?.type, "enabled");
  assertEquals(enabled.reasoning_effort, "high");

  const disabled = await captureChatRequest(
    [model("glm-5.3-flash", { reasoning: true })],
    "",
    thinkingOff,
  );
  // GLM always reasons and rejects thinking.type=disabled; an explicit off
  // leaves the default enabled mode instead of sending an invalid switch.
  assertEquals(disabled.thinking, undefined);
  assertEquals(disabled.reasoning_effort, undefined);
});

test("IsGLMModel", () => {
  assertEquals(isGLMModel("glm-5.3-flash"), true);
  assertEquals(isGLMModel("zai/GLM-5"), true);
  assertEquals(isGLMModel("claude-sonnet-4-6"), false);
});

test("GLMReasoningEffort", () => {
  assertEquals(glmReasoningEffort(thinkingMinimal), "low");
  assertEquals(glmReasoningEffort(thinkingLow), "low");
  assertEquals(glmReasoningEffort(thinkingMedium), "high");
  assertEquals(glmReasoningEffort(thinkingHigh), "high");
  assertEquals(glmReasoningEffort(thinkingXHigh), "high");
  assertEquals(glmReasoningEffort(thinkingMax), "max");
});

test("OpenAIRequiresReasoningContentForGatewayModels", () => {
  const p = createOpenAIProvider("k", "https://gateway.test/v1", []);
  // The requested ID is authoritative for IDs the gateway catalog omits.
  assertEquals(
    p.requiresReasoningContentOnAssistant(undefined, "mimo-v2.5-pro"),
    true,
  );
  assertEquals(
    p.requiresReasoningContentOnAssistant(undefined, "xiaomi/mimo-v2.5"),
    true,
  );
  assertEquals(
    p.requiresReasoningContentOnAssistant(undefined, "moonshotai/kimi-k2.5"),
    true,
  );
  assertEquals(
    p.requiresReasoningContentOnAssistant(undefined, "qwen3.5-flash"),
    false,
  );
  // Gateway-hosted DeepSeek must not synthesize an empty placeholder.
  assertEquals(
    p.requiresReasoningContentOnAssistant(
      model("deepseek-v4.1-flash-1017", { reasoning: true }),
      "deepseek-v4.1-flash-1017",
    ),
    false,
  );
  assertEquals(isKimiModel("Kimi-K3"), true);
  assertEquals(isMiMoModel("MIMO-v2.5"), true);
});

test("OpenAIReasoningEffortUnsupportedRetriesWithoutIt", async () => {
  let requests = 0;
  const fallbacks: ParameterFallback[] = [];
  const { provider: p } = createMockOpenAIProvider(
    [model("deepseek-v4.1-flash", { reasoning: true })],
    "data: [DONE]\n",
  );
  p.setParameterFallbackHandler((fb) => fallbacks.push(fb));
  p.client = mockClient(() => {
    requests++;
    if (requests === 1) {
      return new Response(
        JSON.stringify({
          error: { message: "unknown parameter: reasoning_effort" },
        }),
        { status: 400 },
      );
    }
    return new Response("data: [DONE]\n", { status: 200 });
  });
  const events = await chatAndCollect(
    p,
    params({
      modelId: "deepseek-v4.1-flash",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    }),
  );
  assertEquals(requests, 2);
  const retryDetail = events.find((e) => e.type === streamRetry)?.retryDetail;
  assert((retryDetail ?? "").includes("reasoning_effort"));
  assertEquals(fallbacks.length, 1);
  assertEquals(fallbacks[0].modelId, "deepseek-v4.1-flash");
  assertEquals(fallbacks[0].parameter, parameterReasoningEffort);
  assertEquals(fallbacks[0].thinkingFormat, "thinking-only");
});

test("OpenAIReasoningEffortFallbackIgnoresUnrelatedBadRequests", async () => {
  let requests = 0;
  const fallbacks: ParameterFallback[] = [];
  const { provider: p } = createMockOpenAIProvider(
    [model("deepseek-v4.1-flash", { reasoning: true })],
    "data: [DONE]\n",
  );
  p.setParameterFallbackHandler((fb) => fallbacks.push(fb));
  p.client = mockClient(() => {
    requests++;
    if (requests === 1) {
      return new Response(JSON.stringify({ error: { message: "bad input" } }), {
        status: 400,
      });
    }
    return new Response("data: [DONE]\n", { status: 200 });
  });
  const events = await chatAndCollect(
    p,
    params({
      modelId: "deepseek-v4.1-flash",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    }),
  );
  assertEquals(requests, 1);
  assertEquals(fallbacks.length, 0);
  assert(events.some((e) => e.type === streamError));
});

test("OpenAIThinkingFormatFromModelCompat", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [
      model("compat-test", {
        reasoning: true,
        compat: { thinkingFormat: "deepseek" },
      }),
    ],
    "data: [DONE]\n",
  );
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "compat-test",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    }),
  );
  const req = JSON.parse(body) as OpenAIChatRequest;
  assertEquals(req.thinking?.type, "enabled");
  assertEquals(req.reasoning_effort, "high");
});

test("OpenAIThinkingFormatQwen", async (t) => {
  const cases = [
    {
      name: "qwen3.7-plus low",
      modelID: "qwen3.7-plus",
      level: thinkingLow,
      wantBudget: 500,
    },
    {
      name: "qwen3.7-plus medium",
      modelID: "qwen3.7-plus",
      level: thinkingMedium,
      wantBudget: 4096,
    },
    {
      name: "qwen3.6-flash high",
      modelID: "qwen3.6-flash",
      level: thinkingHigh,
      wantBudget: 4096,
    },
    {
      name: "qwen3.8-max-preview xhigh",
      modelID: "qwen3.8-max-preview",
      level: thinkingXHigh,
      wantBudget: 10240,
    },
  ];
  for (const tc of cases) {
    await t.step(tc.name, async () => {
      const { provider: p } = createMockOpenAIProvider(
        [model(tc.modelID, { reasoning: true })],
        "data: [DONE]\n",
      );
      let body = "";
      p.client = mockClient((req) => {
        body = req.body;
        return new Response("data: [DONE]\n", { status: 200 });
      });
      await chatAndCollect(
        p,
        params({
          modelId: tc.modelID,
          messages: [createUserMessage("hi")],
          thinkingLevel: tc.level,
        }),
      );
      const req = JSON.parse(body) as OpenAIChatRequest;
      assertEquals(req.enable_thinking, true);
      assertEquals(req.thinking_budget, tc.wantBudget);
      assertEquals(req.reasoning_effort ?? "", "");
      assertEquals(req.thinking, undefined);
    });
  }
});

// ─── max tokens / compat fields ──────────────────────────────────────────────

test("OpenAIOmitsMaxTokensByDefault", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [model("gpt-test", { maxTokens: 64000 })],
    "data: [DONE]\n",
  );
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "gpt-test",
      messages: [createUserMessage("hi")],
    }),
  );
  const raw = JSON.parse(body) as Record<string, unknown>;
  assert(!("max_tokens" in raw));
  assert(!("max_completion_tokens" in raw));
});

test("OpenAIInfersMaxCompletionTokensForNewModels", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [model("gpt-5-mini", { maxTokens: 64000 })],
    "data: [DONE]\n",
  );
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "gpt-5-mini",
      messages: [createUserMessage("summarize")],
      maxTokens: 2048,
    }),
  );
  const raw = JSON.parse(body) as Record<string, unknown>;
  assert(!("max_tokens" in raw));
  assertEquals(raw["max_completion_tokens"], 2048);
});

test("OpenAIModelCompatRequestFields", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [
      model("compat-fields", {
        reasoning: true,
        compat: {
          maxTokensField: "max_completion_tokens",
          supportsReasoningEffort: false,
        },
      }),
    ],
    "data: [DONE]\n",
  );
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "compat-fields",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
      maxTokens: 1234,
    }),
  );
  const raw = JSON.parse(body) as Record<string, unknown>;
  assert(!("max_tokens" in raw));
  assertEquals(raw["max_completion_tokens"], 1234);
  assert(!("reasoning_effort" in raw));
});

test("OpenAIRetriesUnsupportedMaxTokensWithCompletionTokens", async () => {
  let attempts = 0;
  const p = createOpenAIProvider("fake-key", "https://api.test/v1", [
    model("custom-reasoning-model"),
  ]);
  p.client = mockClient((req) => {
    attempts++;
    const raw = JSON.parse(req.body) as Record<string, unknown>;
    if (attempts === 1) {
      assert("max_tokens" in raw);
      return new Response(
        `{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}}`,
        { status: 400 },
      );
    }
    assert(!("max_tokens" in raw));
    assertEquals(raw["max_completion_tokens"], 2048);
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "custom-reasoning-model",
      messages: [createUserMessage("summarize")],
      maxTokens: 2048,
    }),
  );
  assertEquals(attempts, 2);
});

test("OpenAIRequiresReasoningContentOnAssistant", async () => {
  const { provider: p } = createMockOpenAIProvider(
    [
      model("compat-reasoning", {
        compat: { requiresReasoningContentOnAssistant: true },
      }),
    ],
    "data: [DONE]\n",
  );
  let body = "";
  p.client = mockClient((req) => {
    body = req.body;
    return new Response("data: [DONE]\n", { status: 200 });
  });
  await chatAndCollect(
    p,
    params({
      modelId: "compat-reasoning",
      messages: [
        {
          role: "assistant",
          contents: [{ type: "text", text: "previous answer" }],
          timestamp: new Date(),
        },
        createUserMessage("continue"),
      ],
    }),
  );
  const raw = JSON.parse(body) as Record<string, unknown>;
  const messages = raw["messages"] as Array<Record<string, unknown>>;
  assert(messages.length > 0);
  assert("reasoning_content" in messages[0]);
  assertEquals(messages[0]["reasoning_content"], "");
});

test("OpenAIOfficialDeepSeekRequiresReasoningContent", () => {
  const p = createOpenAIProvider("key", "https://api.deepseek.com", []);
  assertEquals(
    p.requiresReasoningContentOnAssistant(
      model("deepseek-v4.1-flash", { reasoning: true }),
      "deepseek-v4.1-flash",
    ),
    true,
  );
});

test("OpenAIGatewayDeepSeekDoesNotSynthesizeEmptyReasoning", async () => {
  const gatewayModel = model("deepseek-v4.1-flash-1017", { reasoning: true });
  const { provider: p, requests } = createMockOpenAIProvider(
    [gatewayModel],
    "data: [DONE]\n",
  );
  assertEquals(
    p.requiresReasoningContentOnAssistant(
      gatewayModel,
      "deepseek-v4.1-flash-1017",
    ),
    false,
  );
  await chatAndCollect(
    p,
    params({
      modelId: "deepseek-v4.1-flash-1017",
      messages: [
        createUserMessage("hi"),
        createAssistantToolCall([{ type: "text", text: "answer" }]),
      ],
    }),
  );
  const messages = decodeBody(requests[0])["messages"] as Array<
    Record<string, unknown>
  >;
  assert(!("reasoning_content" in messages[1]));
});

test("OpenAIReplaysActualAssistantReasoningOnToolContinuations", async () => {
  const models: Array<{ id: string; compat?: Model["compat"] }> = [
    { id: "qwen3.5-flash" },
    { id: "qwen3.8-flash" },
    { id: "glm-5.3-flash" },
    { id: "minimax-m3" },
    { id: "step-3.7-flash", compat: { thinkingFormat: "kimi" } },
    { id: "deepseek-v4.1-flash-1017" },
  ];
  for (const tc of models) {
    const { provider: p, requests } = createMockOpenAIProvider(
      [model(tc.id, { reasoning: true, compat: tc.compat })],
      "data: [DONE]\n",
    );
    await chatAndCollect(
      p,
      params({
        modelId: tc.id,
        messages: [
          createUserMessage("hi"),
          createAssistantToolCall([
            { type: "thinking", thinking: "prior reasoning text" },
            {
              type: "toolCall",
              toolCall: { id: "call_1", name: "read", arguments: {} },
            },
          ]),
          createToolResultMessage("call_1", "read", "ok", false),
        ],
        tools: [
          { name: "read", description: "", parameters: { type: "object" } },
        ],
      }),
    );
    const messages = decodeBody(requests[0])["messages"] as Array<
      Record<string, unknown>
    >;
    assertEquals(
      messages[1]["reasoning_content"],
      "prior reasoning text",
      `${tc.id} should replay recorded reasoning`,
    );
  }
});

test("OpenAIMiMoReplaysReasoningContentWithToolCalls", async () => {
  const toolCall = {
    type: "toolCall",
    toolCall: { id: "call_1", name: "read", arguments: {} },
  };
  const tools = [
    { name: "read", description: "", parameters: { type: "object" } },
  ];

  async function requestFor(
    models: Model[],
    modelId: string,
    messages: Message[],
  ): Promise<Array<Record<string, unknown>>> {
    const p = createOpenAIProvider("fake-key", "https://api.b.ai/v1", models);
    let body = "";
    p.client = mockClient((req) => {
      body = req.body;
      return new Response("data: [DONE]\n", { status: 200 });
    });
    await chatAndCollect(p, params({ modelId, messages, tools }));
    return JSON.parse(body)["messages"] as Array<Record<string, unknown>>;
  }

  const recorded = await requestFor(
    [model("mimo-v2.5-pro", { reasoning: true })],
    "mimo-v2.5-pro",
    [
      createUserMessage("hi"),
      createAssistantToolCall([
        { type: "thinking", thinking: "prior reasoning text" },
        toolCall,
      ]),
      createToolResultMessage("call_1", "read", "ok", false),
    ],
  );
  assertEquals(recorded[1]["reasoning_content"], "prior reasoning text");
  assert(Array.isArray(recorded[1]["tool_calls"]));

  const missing = await requestFor(
    [model("mimo-v2.5-pro", { reasoning: true })],
    "mimo-v2.5-pro",
    [
      createUserMessage("hi"),
      createAssistantToolCall([toolCall]),
      createToolResultMessage("call_1", "read", "ok", false),
    ],
  );
  assertEquals(missing[1]["reasoning_content"], "");

  const unregistered = await requestFor(
    [model("another-model", { reasoning: true })],
    "mimo-v2.5-pro",
    [
      createUserMessage("hi"),
      createAssistantToolCall([toolCall]),
      createToolResultMessage("call_1", "read", "ok", false),
    ],
  );
  assertEquals(unregistered[1]["reasoning_content"], "");
});

// ─── normalizeToolResultSequence ─────────────────────────────────────────────

test("NormalizeToolResultSequenceRepairsMissingKimiResponses", () => {
  const messages: Message[] = [
    createAssistantToolCall([
      {
        type: "toolCall",
        toolCall: {
          id: "read:26",
          name: "read",
          arguments: { path: "main.go" },
        },
      },
    ]),
    createUserMessage("continue"),
  ];
  const got = normalizeToolResultSequence(messages);
  assertEquals(got.length, 3);
  assertEquals(got[1].role, "toolResult");
  assertEquals(got[1].toolCallId, "read:26");
  assertEquals(got[1].toolName, "read");
  assert(got[1].isError === true);
  assert((got[1].content ?? "").includes("unavailable"));
  assertEquals(got[2].role, "user");
});

test("NormalizeToolResultSequenceDoesNotDuplicateResults", () => {
  const messages: Message[] = [
    createAssistantToolCall([
      {
        type: "toolCall",
        toolCall: { id: "call-1", name: "read" },
      },
    ]),
    createToolResultMessage("call-1", "read", "ok", false),
  ];
  assertEquals(normalizeToolResultSequence(messages).length, messages.length);
});

test("NormalizeToolResultSequenceOrdersAndFiltersResults", () => {
  const messages: Message[] = [
    createAssistantToolCall([
      { type: "toolCall", toolCall: { id: "a", name: "read" } },
      { type: "toolCall", toolCall: { id: "b", name: "grep" } },
    ]),
    createToolResultMessage("stale", "old", "bad", false),
    createToolResultMessage("b", "grep", "B", false),
    createToolResultMessage("b", "grep", "duplicate", false),
    createToolResultMessage("a", "read", "A", false),
  ];
  const got = normalizeToolResultSequence(messages);
  assertEquals(got.length, 3);
  assertEquals(got[1].toolCallId, "a");
  assertEquals(got[2].toolCallId, "b");
});

test("NormalizeToolResultSequenceDropsOrphanedResults", () => {
  const messages: Message[] = [
    createAssistantToolCall([
      {
        type: "toolCall",
        toolCall: { id: "call-1", name: "read" },
      },
    ]),
    createToolResultMessage("call-1", "read", "ok", false),
    createToolResultMessage("read:25", "read", "stale", false),
    createUserMessage("continue"),
  ];
  const got = normalizeToolResultSequence(messages);
  assertEquals(got.length, 3);
  assertEquals(got[2].role, "user");
});

test("OpenAIRequiresReasoningContentForKimiModels", () => {
  const p = createOpenAIProvider("key", "https://api.test/v1", []);
  assert(p.requiresReasoningContentOnAssistant(model("kimi-k3")));
  assert(p.requiresReasoningContentOnAssistant(model("k3")));
});

// ─── cache / tool call parsing ───────────────────────────────────────────────

test("OpenAICache_CacheHit", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":5,"total_tokens":1005,"prompt_tokens_details":{"cached_tokens":750}}}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.input, 1000);
  assertEquals(u.output, 5);
  assertEquals(u.cacheRead, 750);
  assertEquals(cacheInfo(u), "Cache: 75%");
});

test("OpenAICache_NoCache", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":8,"total_tokens":208}}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.input, 200);
  assertEquals(u.cacheRead, 0);
  assertEquals(cacheInfo(u), "Cache: 0%");
});

test("OpenAICache_100Pct", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"Full"}}]}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":500,"completion_tokens":4,"total_tokens":504,"prompt_tokens_details":{"cached_tokens":500}}}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.cacheRead, 500);
  assertEquals(cacheInfo(u), "Cache: 100%");
});

test("OpenAICache_ProxyFirstChunkHasUsage", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"Hey"}}],"usage":{"prompt_tokens":800,"completion_tokens":3,"total_tokens":803,"prompt_tokens_details":{"cached_tokens":600}}}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.input, 800);
  assertEquals(u.cacheRead, 600);
  assertEquals(cacheInfo(u), "Cache: 75%");
});

test("OpenAICache_ProxyFirstWinsOnConflict", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"A"}}],"usage":{"prompt_tokens":1000,"completion_tokens":6,"total_tokens":1006,"prompt_tokens_details":{"cached_tokens":750}}}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":999,"completion_tokens":99,"total_tokens":1098,"prompt_tokens_details":{"cached_tokens":800}}}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.input, 1000);
  assertEquals(u.output, 6);
  assertEquals(u.cacheRead, 750);
  assertEquals(cacheInfo(u), "Cache: 75%");
});

test("OpenAICache_ProxySplitUsage", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"B"}}],"usage":{"prompt_tokens":400,"completion_tokens":7,"total_tokens":407}}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0,"prompt_tokens_details":{"cached_tokens":300}}}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, params({ messages: [createUserMessage("hi")] })),
  );
  assertEquals(u.input, 400);
  assertEquals(u.output, 7);
  assertEquals(u.cacheRead, 300);
  assertEquals(cacheInfo(u), "Cache: 75%");
});

test("OpenAIToolCall_MissingIDGetsFallback", async () => {
  const sse =
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"type":"function","function":{"name":"bash","arguments":"{\\"command\\":"}}]},"finish_reason":null}]}\n' +
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"type":"function","function":{"arguments":"\\"echo hi\\"}"}}]},"finish_reason":null}]}\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const events = await chatAndCollect(
    p,
    params({ messages: [createUserMessage("hi")] }),
  );
  const got = events.find((e) => e.type === streamToolCall)?.toolCall;
  assert(got !== undefined);
  assert(got!.id !== "");
  assert(got!.id.startsWith("openai_toolcall_"));
  assertEquals(got!.name, "bash");
  assertEquals(JSON.stringify(got!.arguments), '{"command":"echo hi"}');
});

test("OpenAIReportsUnexpectedEOFWithoutTerminalMarker", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n';
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const events = await chatAndCollect(
    p,
    params({ modelId: "mock", messages: [createUserMessage("hi")] }),
  );
  const err = events.find((e) => e.type === streamError);
  assert(err !== undefined);
  assert(
    (err.error?.message ?? "").includes("unexpected EOF"),
    `unexpected error ${err.error?.message}`,
  );
});

test("ResponsesIncompleteReasonMapsToStopReason", async () => {
  const p = createOpenAIProvider("test-key", "https://api.test/v1", [
    model("mock"),
  ]);
  p.setUseResponsesAPI(true);
  const sse =
    'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}\n';
  p.client = mockClient(() => {
    return new Response(sse, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const events = await chatAndCollect(
    p,
    params({ modelId: "mock", messages: [createUserMessage("hi")] }),
  );
  const done = events.find((e) => e.type === streamDone);
  assert(done !== undefined);
  assertEquals(done.stopReason, "length");
});

test("OpenAIToolCall_AcceptsObjectArguments", async () => {
  const sse =
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_write","type":"function","function":{"name":"write","arguments":{"path":"internal/raft/node.go","content":"package raft\\n"}}}]},"finish_reason":"tool_calls"}]}\n' +
    "data: [DONE]\n";
  const { provider: p } = createMockOpenAIProvider([model("mock")], sse);
  const events = await chatAndCollect(
    p,
    params({ messages: [createUserMessage("hi")] }),
  );
  const got = events.find((e) => e.type === streamToolCall)?.toolCall;
  assert(got !== undefined);
  assertEquals(got!.id, "call_write");
  assertEquals(got!.name, "write");
  assertEquals(
    JSON.stringify(got!.arguments),
    `{"path":"internal/raft/node.go","content":"package raft\\n"}`,
  );
});
