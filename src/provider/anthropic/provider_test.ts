//
// Deviation: the Go tests inject a custom http.RoundTripper via `p.client`.
// This port injects a fake `HttpClient` and builds plain Response-like objects
// (the provider only reads `status`, `body`, and `text()`).

import { assert, assertEquals } from "../../compat/assert.ts";
import { type HttpClient } from "../http_client.ts";
import {
  cacheInfo,
  type ChatParams,
  type ContentBlock,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type Model,
  type ModelPricing,
  streamDone,
  streamError,
  type StreamEvent,
  streamRetry,
  streamReplayBlock,
  streamTextDelta,
  streamToolCall,
  streamUsage,
  thinkingHigh,
  thinkingMedium,
  thinkingOff,
  thinkingXHigh,
  type ToolCallBlock,
  type ToolDefinition,
  type Usage,
} from "../types.ts";
import {
  createAnthropicProvider,
  createAnthropicProviderWithHTTPClient,
  mergeToolCallInput,
  type Provider,
} from "./provider.ts";
import { resolveAnthropicModels } from "./register.ts";
import { test } from "#testing";

// ─── helpers ─────────────────────────────────────────────────────────────────

const emptyCost: ModelPricing = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

function m(id: string, extra: Partial<Model> = {}): Model {
  return {
    id,
    name: id,
    provider: "anthropic",
    reasoning: false,
    input: ["text"],
    cost: emptyCost,
    contextWindow: 0,
    maxTokens: 0,
    ...extra,
  };
}

function boolPtr(v: boolean): boolean {
  return v;
}

function fakeResponse(
  status: number,
  body: ReadableStream<Uint8Array> | null,
  text = "",
): Response {
  return {
    status,
    body,
    text: () => Promise.resolve(text),
  } as unknown as Response;
}

function sseBody(text: string, err?: Error): ReadableStream<Uint8Array> {
  // The idle-timeout wrapper reads its source eagerly, so a synchronous
  // controller.error() would discard the queued chunk. Real transport errors
  // arrive after prior bytes are delivered, so a delayed error models that.
  const encoder = new TextEncoder();
  let stage = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === 0) {
        stage = 1;
        if (text.length > 0) controller.enqueue(encoder.encode(text));
        return;
      }
      if (stage === 1) {
        stage = 2;
        if (err !== undefined) {
          setTimeout(() => controller.error(err), 1);
        } else {
          controller.close();
        }
      }
    },
  });
}

interface CapturedRequest {
  headers: Headers;
  body: string;
}

function createMockAnthropicProvider(
  models: Model[],
  sse: string,
  bodies?: CapturedRequest[],
  check?: (req: CapturedRequest) => void,
  baseURL = "https://api.anthropic.com",
): Provider {
  const client: HttpClient = {
    fetch(_input, init) {
      const headers =
        init?.headers instanceof Headers
          ? init.headers
          : new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      const captured: CapturedRequest = { headers, body };
      if (check !== undefined) check(captured);
      if (bodies !== undefined) bodies.push(captured);
      return Promise.resolve(fakeResponse(200, sseBody(sse)));
    },
    close() {},
  };
  return createAnthropicProviderWithHTTPClient(
    "fake-key",
    baseURL,
    models,
    client,
  );
}

async function chatAndCollect(
  p: Provider,
  params: ChatParams,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const e of p.chat(params)) events.push(e);
  return events;
}

function mustUsage(events: StreamEvent[]): Usage {
  for (const e of events) {
    if (e.type === streamUsage && e.usage !== undefined) return e.usage;
  }
  throw new Error("no STREAM_USAGE event received");
}

async function captureBody(
  p: Provider,
  params: ChatParams,
  bodies: CapturedRequest[],
): Promise<Record<string, unknown>> {
  await chatAndCollect(p, params);
  if (bodies.length === 0) throw new Error("no request body captured");
  return JSON.parse(bodies[0].body) as Record<string, unknown>;
}

const abortParams = (): ChatParams => ({
  messages: [createUserMessage("hi")],
  systemPrompt: "",
  thinkingLevel: "off",
  maxTokens: 0,
  modelId: "",
  abort: new AbortController().signal,
});

// ─── retry / transport ───────────────────────────────────────────────────────

test("AnthropicRetriesEarlyStreamReadError", async () => {
  const streamErr = new Error(
    "stream error: stream ID 19; INTERNAL_ERROR; received from peer",
  );
  let attempts = 0;
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = {
    fetch() {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(fakeResponse(200, sseBody("", streamErr)));
      }
      return Promise.resolve(
        fakeResponse(200, sseBody('data: {"type":"message_stop"}\n')),
      );
    },
    close() {},
  };

  const events = await chatAndCollect(p, {
    ...abortParams(),
    messages: [createUserMessage("hi")],
  });
  assertEquals(attempts, 2);
  let retryEvent: StreamEvent | undefined;
  let sawDone = false;
  for (const e of events) {
    if (e.type === streamRetry) retryEvent = e;
    if (e.type === streamDone) sawDone = true;
    if (e.type === streamError) {
      throw new Error(`unexpected STREAM_ERROR: ${e.error}`);
    }
  }
  assert(retryEvent !== undefined && sawDone);
  assertEquals(retryEvent!.retryAttempt, 1);
  assertEquals(retryEvent!.retryMaxAttempts, 1);
  assertEquals(retryEvent!.retryMax, 1);
  assertEquals(retryEvent!.retryAfterMs, 1);
});

test("AnthropicDoesNotRetryStreamReadErrorAfterVisibleOutput", async () => {
  const streamErr = new Error(
    "stream error: stream ID 19; INTERNAL_ERROR; received from peer",
  );
  let attempts = 0;
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("mock"),
  ]);
  p.setRetryConfig({ enabled: true, maxRetries: 1, baseDelayMs: 1 });
  p.client = {
    fetch() {
      attempts++;
      return Promise.resolve(
        fakeResponse(
          200,
          sseBody(
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}\n',
            streamErr,
          ),
        ),
      );
    },
    close() {},
  };

  const events = await chatAndCollect(p, {
    ...abortParams(),
    messages: [createUserMessage("hi")],
  });
  assertEquals(attempts, 1);
  let sawText = false;
  let sawError = false;
  for (const e of events) {
    if (e.type === streamTextDelta) sawText = e.textDelta === "hello";
    if (e.type === streamRetry) throw new Error("unexpected StreamRetry");
    if (e.type === streamError) {
      sawError = true;
      assert(
        e.error !== undefined && e.error.message.includes("INTERNAL_ERROR"),
      );
    }
  }
  assert(sawText && sawError);
});

test("AnthropicProviderHTTPProxy", () => {
  const p = createAnthropicProvider(
    "fake-key",
    "https://api.anthropic.com",
    [m("m1")],
    { proxyUrl: "http://127.0.0.1:7890" },
  );
  try {
    assertEquals(p.client.proxyUrl, "http://127.0.0.1:7890");
  } finally {
    p.client.close();
  }
});

// ─── tool_choice / tool calls ────────────────────────────────────────────────

test("AnthropicParallelToolUseRequest", async () => {
  const tools: ToolDefinition[] = [
    {
      name: "read",
      description: "",
      parameters: { type: "object" },
    },
  ];

  let bodies: CapturedRequest[] = [];
  let p = createMockAnthropicProvider(
    [m("mock")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  let req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("use the tools")],
      tools,
    },
    bodies,
  );
  let choice = req.tool_choice as Record<string, unknown> | undefined;
  assert(choice !== undefined);
  assertEquals(choice!.type, "auto");
  assertEquals(choice!.disable_parallel_tool_use, false);

  bodies = [];
  p = createMockAnthropicProvider(
    [m("mock")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("use the tool")],
      tools,
      responseOptions: { parallelTools: false },
    },
    bodies,
  );
  choice = req.tool_choice as Record<string, unknown> | undefined;
  assert(choice !== undefined);
  assertEquals(choice!.disable_parallel_tool_use, true);

  bodies = [];
  p = createMockAnthropicProvider(
    [m("mock", { compat: { supportsParallelToolCalls: false } })],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("use the tool")],
      tools,
    },
    bodies,
  );
  assertEquals(req.tool_choice, undefined);

  bodies = [];
  p = createMockAnthropicProvider(
    [m("mock", { compat: { supportsParallelToolCalls: false } })],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("use the tool")],
      tools,
      responseOptions: { parallelTools: true },
    },
    bodies,
  );
  assertEquals(req.tool_choice, undefined);

  bodies = [];
  p = createMockAnthropicProvider(
    [
      m("mock", {
        compat: { supportsParallelToolCalls: true, supportsToolChoice: false },
      }),
    ],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("use the tool")],
      tools,
    },
    bodies,
  );
  assertEquals(req.tool_choice, undefined);
});

test("MergeToolCallInputPreservesInitialOnMalformedStream", () => {
  const got = mergeToolCallInput('{"path":"a"}', '{"path":"b"');
  assertEquals(got, '{"path":"a"}');
});

test("AnthropicStreamMultipleToolCallsWithInitialInput", async () => {
  const sse =
    [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"read","input":{"path":"a"}}}',
      'data: {"type":"content_block_stop","index":0}',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call-2","name":"read","input":{"path":"b"}}}',
      'data: {"type":"content_block_stop","index":1}',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
    ].join("\n") + "\n";
  const p = createMockAnthropicProvider([m("mock")], sse);
  const calls: ToolCallBlock[] = [];
  for (const event of await chatAndCollect(p, {
    ...abortParams(),
    modelId: "mock",
    messages: [createUserMessage("read both")],
  })) {
    if (event.type === streamToolCall && event.toolCall !== undefined) {
      calls.push(event.toolCall);
    }
  }
  assertEquals(calls.length, 2);
  assertEquals(calls[0].id, "call-1");
  assertEquals(calls[1].id, "call-2");
  assertEquals(calls[0].arguments, { path: "a" });
  assertEquals(calls[1].arguments, { path: "b" });
});

test("AnthropicCustomHeaders", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("claude-test")],
    'data: {"type":"message_stop"}\n',
    bodies,
    (req) => {
      assertEquals(req.headers.get("X-Custom-Header"), "custom-value");
      assertEquals(req.headers.get("anthropic-version"), "2024-01-01");
    },
  );
  p.setHeaders({
    "X-Custom-Header": "custom-value",
    "anthropic-version": "2024-01-01",
  });
  await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
});

// ─── convertMessages / cache_control ─────────────────────────────────────────

test("ConvertMessagesPreservesCacheControlOnSingleTextBlock", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com");
  p.setCacheControlEnabled(boolPtr(true));
  const msgs = p.convertMessages({
    messages: [
      {
        role: "user",
        contents: [
          {
            type: "text",
            text: "cached text",
            cache_control: { type: "ephemeral" },
          },
        ],
        timestamp: new Date(),
      },
    ],
  } as ChatParams);
  assertEquals(msgs.length, 1);
  const blocks = msgs[0].content as unknown as Array<Record<string, unknown>>;
  assert(Array.isArray(blocks));
  assertEquals(blocks.length, 1);
  assertEquals(blocks[0].cache_control, { type: "ephemeral" });
});

test("ConvertMessagesOmitsCacheControlWhenDisabled", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com");
  p.setCacheControlEnabled(boolPtr(false));
  const msgs = p.convertMessages({
    messages: [
      {
        role: "user",
        contents: [
          {
            type: "text",
            text: "cached text",
            cache_control: { type: "ephemeral" },
          },
        ],
        timestamp: new Date(),
      },
    ],
  } as ChatParams);
  assertEquals(msgs[0].content, "cached text");
});

test("ChatRequestPreservesCacheControlOnSingleTextBlock", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("claude-test")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  p.setCacheControlEnabled(boolPtr(true));
  await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [
      {
        role: "user",
        contents: [
          {
            type: "text",
            text: "cached text",
            cache_control: { type: "ephemeral" },
          },
        ],
        timestamp: new Date(),
      },
    ],
  });
  const req = JSON.parse(bodies[0].body) as Record<string, unknown>;
  const messages = req.messages as Array<Record<string, unknown>>;
  assertEquals(messages.length, 1);
  const blocks = messages[0].content as Array<Record<string, unknown>>;
  assert(Array.isArray(blocks));
  assertEquals(blocks.length, 1);
  assertEquals(blocks[0].cache_control, { type: "ephemeral" });
});

test("ChatRequestUsesExplicitMaxTokens", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("claude-test")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
    maxTokens: 4096,
  });
  const req = JSON.parse(bodies[0].body) as Record<string, unknown>;
  assertEquals(req.max_tokens, 4096);
});

test("ChatRequestExplicitZeroMaxTokensFallsBackToDefault", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("claude-test", { maxTokens: 0, maxTokensSet: true })],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
  const req = JSON.parse(bodies[0].body) as Record<string, unknown>;
  assertEquals(req.max_tokens, 16384);
});

test("ChatRequestHostedWebSearchTool", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("claude-test")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("search the web")],
    tools: [
      {
        name: "web_search",
        description: "",
        kind: "hosted",
        provider: "anthropic",
        providerType: "messages",
      },
    ],
  });
  const req = JSON.parse(bodies[0].body) as Record<string, unknown>;
  const tools = req.tools as Array<Record<string, unknown>>;
  assertEquals(tools.length, 1);
  assertEquals(tools[0].type, "web_search_20250305");
  assertEquals(tools[0].name, "web_search");
});

test("ConvertMessagesAnthropicToolResultEmptyContentFallback", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com");
  const msgs = p.convertMessages({
    messages: [createToolResultMessage("toolu_1", "bash", "", false)],
  } as ChatParams);
  assertEquals(msgs.length, 1);
  assertEquals(msgs[0].role, "user");
  const blocks = msgs[0].content as unknown as Array<Record<string, unknown>>;
  assert(Array.isArray(blocks));
  assertEquals(blocks.length, 1);
  assertEquals(blocks[0].type, "tool_result");
  assertEquals(blocks[0].tool_use_id, "toolu_1");
  assertEquals(blocks[0].content, "Tool completed with no output.");
});

test("ConvertMessagesAnthropicGroupsConsecutiveToolResults", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com");
  const contents: ContentBlock[] = [
    { type: "text", text: "second" },
    { type: "image", image: { mimeType: "image/png", data: "abc123" } },
  ];
  const msgs = p.convertMessages({
    messages: [
      createToolResultMessage("toolu_1", "read", "first", false),
      createToolResultMessage(
        "toolu_2",
        "screenshot",
        "image result",
        false,
        contents,
      ),
      createAssistantMessage([{ type: "text", text: "done" }]),
    ],
  } as ChatParams);
  assertEquals(msgs.length, 2);
  assertEquals(msgs[0].role, "user");
  const blocks = msgs[0].content as unknown as Array<Record<string, unknown>>;
  assert(Array.isArray(blocks));
  assertEquals(blocks.length, 3);
  assertEquals(blocks[0].type, "tool_result");
  assertEquals(blocks[0].tool_use_id, "toolu_1");
  assertEquals(blocks[0].content, "first");
  assertEquals(blocks[1].type, "tool_result");
  assertEquals(blocks[1].tool_use_id, "toolu_2");
  assertEquals(blocks[1].content, "second");
  assertEquals(blocks[2].type, "image");
  assertEquals((blocks[2].source as Record<string, unknown>).data, "abc123");
});

// ─── thinking formats ────────────────────────────────────────────────────────

async function captureThinking(
  models: Model[],
  format: string,
  params: Partial<ChatParams>,
): Promise<Record<string, unknown>> {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    models,
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  if (format !== "") p.setThinkingFormat(format);
  await chatAndCollect(p, { ...abortParams(), ...params });
  return JSON.parse(bodies[0].body) as Record<string, unknown>;
}

test("AnthropicThinkingFormatDeepSeek", async () => {
  const req = await captureThinking(
    [m("deepseek-test", { reasoning: true })],
    "deepseek",
    {
      modelId: "deepseek-test",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingXHigh,
    },
  );
  const thinking = req.thinking as Record<string, unknown>;
  assertEquals(thinking.type, "enabled");
  assertEquals(thinking.budget_tokens, undefined);
  assertEquals((req.output_config as Record<string, unknown>).effort, "high");
});

test("AnthropicThinkingFormatDeepSeekHigh", async () => {
  const req = await captureThinking(
    [m("deepseek-v4-pro", { reasoning: true })],
    "deepseek",
    {
      modelId: "deepseek-v4-pro",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    },
  );
  assertEquals((req.thinking as Record<string, unknown>).type, "enabled");
  assertEquals((req.output_config as Record<string, unknown>).effort, "high");
});

test("AnthropicThinkingOmittedForNonReasoningModel", async () => {
  const req = await captureThinking(
    [m("claude-opus-test", { reasoning: false })],
    "",
    {
      modelId: "claude-opus-test",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingMedium,
    },
  );
  assertEquals(req.thinking, undefined);
  assertEquals(req.output_config, undefined);
});

test("AnthropicThinkingFormatDeepSeekOffSendsDisabled", async () => {
  const req = await captureThinking(
    [m("deepseek-test", { reasoning: true })],
    "deepseek",
    {
      modelId: "deepseek-test",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingOff,
    },
  );
  assertEquals((req.thinking as Record<string, unknown>).type, "disabled");
  assertEquals(req.output_config, undefined);
});

test("AnthropicThinkingOnlyOffSendsDisabled", async () => {
  const req = await captureThinking(
    [m("custom-thinking-model", { reasoning: true })],
    "thinking-only",
    {
      modelId: "custom-thinking-model",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingOff,
    },
  );
  assertEquals((req.thinking as Record<string, unknown>).type, "disabled");
});

test("AnthropicThinkingAdaptiveForOpus47", async () => {
  const req = await captureThinking(
    [m("claude-opus-4-7", { reasoning: true })],
    "",
    {
      modelId: "claude-opus-4-7",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
    },
  );
  const thinking = req.thinking as Record<string, unknown>;
  assertEquals(thinking.type, "adaptive");
  assertEquals(thinking.budget_tokens, undefined);
  assertEquals((req.output_config as Record<string, unknown>).effort, "high");
});

test("AnthropicThinkingAdaptiveFromModelCompat", async () => {
  const req = await captureThinking(
    [
      m("custom-adaptive", {
        reasoning: true,
        compat: { forceAdaptiveThinking: true },
      }),
    ],
    "",
    {
      modelId: "custom-adaptive",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingMedium,
    },
  );
  assertEquals((req.thinking as Record<string, unknown>).type, "adaptive");
  assertEquals((req.output_config as Record<string, unknown>).effort, "medium");
});

// ─── usage / cache accounting ────────────────────────────────────────────────

async function usageFor(sse: string): Promise<Usage> {
  const p = createMockAnthropicProvider([m("mock")], sse);
  return mustUsage(
    await chatAndCollect(p, {
      ...abortParams(),
      messages: [createUserMessage("hi")],
    }),
  );
}

test("AnthropicCache_FirstTurn", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_1","content":[],"stop_reason":null,"usage":{"input_tokens":1000,"output_tokens":0,"cache_creation_input_tokens":5000,"cache_read_input_tokens":0}}}\n' +
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n' +
    'data: {"type":"content_block_stop","index":0}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 1000);
  assertEquals(u.output, 10);
  assertEquals(u.cacheRead, 0);
  assertEquals(u.cacheWrite, 5000);
  assertEquals(u.totalTokens, 6010);
  assertEquals(cacheInfo(u), "CacheWrite: 5000");
});

test("AnthropicCache_CachedTurn", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_2","content":[],"stop_reason":null,"usage":{"input_tokens":1000,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":750}}}\n' +
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"World"}}\n' +
    'data: {"type":"content_block_stop","index":0}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 1000);
  assertEquals(u.output, 15);
  assertEquals(u.cacheRead, 750);
  assertEquals(u.cacheWrite, 0);
  assertEquals(u.totalTokens, 1765);
  assertEquals(cacheInfo(u), "Cache: 43%");
});

test("AnthropicCache_NoCache", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_3","content":[],"stop_reason":null,"usage":{"input_tokens":200,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}\n' +
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n' +
    'data: {"type":"content_block_stop","index":0}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 200);
  assertEquals(u.cacheRead, 0);
  assertEquals(u.cacheWrite, 0);
  assertEquals(u.totalTokens, 205);
  assertEquals(cacheInfo(u), "Cache: 0%");
});

test("AnthropicCache_ProxyAllUsageInMessageDelta", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_4","content":[],"stop_reason":null}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hey"}}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":800,"output_tokens":20,"cache_read_input_tokens":600,"cache_creation_input_tokens":0}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 800);
  assertEquals(u.output, 20);
  assertEquals(u.cacheRead, 600);
  assertEquals(u.totalTokens, 1420);
  assertEquals(cacheInfo(u), "Cache: 43%");
});

test("AnthropicCache_ProxySplitUsage", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_5","content":[],"stop_reason":null,"usage":{"input_tokens":500,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":500}}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 500);
  assertEquals(u.output, 8);
  assertEquals(u.cacheRead, 500);
  assertEquals(u.totalTokens, 1008);
  assertEquals(cacheInfo(u), "Cache: 50%");
});

test("AnthropicCache_FirstWinsOnConflict", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg_6","content":[],"stop_reason":null,"usage":{"input_tokens":1000,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":750}}}\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done"}}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":999,"output_tokens":12,"cache_read_input_tokens":800}}\n' +
    'data: {"type":"message_stop"}\n';
  const u = await usageFor(sse);
  assertEquals(u.input, 1000);
  assertEquals(u.cacheRead, 750);
  assertEquals(u.output, 12);
});

// ─── sampling params suppression ─────────────────────────────────────────────

test("AnthropicThinkingDropsSamplingParams", async () => {
  const req = await captureThinking([m("mock", { reasoning: true })], "", {
    modelId: "mock",
    messages: [createUserMessage("hi")],
    thinkingLevel: thinkingMedium,
    temperature: 0.7,
    topP: 0.9,
  });
  assert(req.thinking !== undefined);
  assertEquals(req.temperature, undefined);
  assertEquals(req.top_p, undefined);
});

test("AnthropicDisableSamplingParamsCompat", async () => {
  const req = await captureThinking(
    [m("mock", { compat: { disableSamplingParams: true } })],
    "",
    {
      modelId: "mock",
      messages: [createUserMessage("hi")],
      thinkingLevel: "off",
      temperature: 0.7,
      topP: 0.9,
    },
  );
  assertEquals(req.thinking, undefined);
  assertEquals(req.temperature, undefined);
  assertEquals(req.top_p, undefined);
});

test("AnthropicSamplingParamsDroppedByDefault", async () => {
  const req = await captureThinking([m("mock")], "", {
    modelId: "mock",
    messages: [createUserMessage("hi")],
    thinkingLevel: "off",
    temperature: 0.7,
    topP: 0.9,
  });
  assertEquals(req.temperature, undefined);
  assertEquals(req.top_p, undefined);
});

test("AnthropicSamplingParamsPassThrough", async () => {
  const req = await captureThinking(
    [m("mock", { compat: { disableSamplingParams: false } })],
    "",
    {
      modelId: "mock",
      messages: [createUserMessage("hi")],
      thinkingLevel: "off",
      temperature: 0.7,
      topP: 0.9,
    },
  );
  assertEquals(req.temperature, 0.7);
  assertEquals(req.top_p, 0.9);
});

// ─── register ────────────────────────────────────────────────────────────────

test("AnthropicReportsUnexpectedEOFWithoutMessageStop", async () => {
  const p = createMockAnthropicProvider(
    [m("claude-test")],
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial"}}\n',
  );
  const events = await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
  const err = events.find((e) => e.type === streamError);
  assert(err !== undefined);
  assert(
    (err.error?.message ?? "").includes("unexpected EOF"),
    `unexpected error ${err.error?.message}`,
  );
});

test("AnthropicEmitsSignedThinkingReplayBlock", async () => {
  const sse =
    'data: {"type":"content_block_start","content_block":{"type":"thinking"}}\n' +
    'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"plan"}}\n' +
    'data: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"sig"}}\n' +
    'data: {"type":"content_block_stop"}\n' +
    'data: {"type":"message_stop"}\n';
  const p = createMockAnthropicProvider([m("claude-test")], sse);
  const events = await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
  const replay = events.find((e) => e.type === streamReplayBlock);
  assert(replay?.replayBlock !== undefined);
  assertEquals(replay.replayBlock.type, "thinking");
  assertEquals(replay.replayBlock.thinking, "plan");
  assertEquals(replay.replayBlock.signature, "sig");
});

test("AnthropicEmitsRedactedThinkingReplayBlock", async () => {
  const sse =
    'data: {"type":"content_block_start","content_block":{"type":"redacted_thinking","data":"opaque"}}\n' +
    'data: {"type":"content_block_stop"}\n' +
    'data: {"type":"message_stop"}\n';
  const p = createMockAnthropicProvider([m("claude-test")], sse);
  const events = await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
  const replay = events.find((e) => e.type === streamReplayBlock);
  assert(replay?.replayBlock !== undefined);
  assertEquals(replay.replayBlock.type, "redacted_thinking");
  assertEquals(replay.replayBlock.data, "opaque");
});

test("AnthropicEmitsServerToolReplayBlockWithStreamedInput", async () => {
  const sse =
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","caller":{"type":"direct"}}}\n' +
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"python\\"}"}}\n' +
    'data: {"type":"content_block_stop","index":1}\n' +
    'data: {"type":"message_stop"}\n';
  const p = createMockAnthropicProvider([m("claude-test")], sse);
  const events = await chatAndCollect(p, {
    ...abortParams(),
    modelId: "claude-test",
    messages: [createUserMessage("hi")],
  });
  const replay = events.find(
    (e) =>
      e.type === streamReplayBlock && e.replayBlock?.type === "server_tool_use",
  );
  assert(replay?.replayBlock?.raw !== undefined);
  assertEquals(replay.replayBlock.raw, {
    type: "server_tool_use",
    id: "srvtoolu_1",
    name: "web_search",
    caller: { type: "direct" },
    input: { query: "python" },
  });

  const messages = p.convertMessages({
    ...abortParams(),
    modelId: "claude-test",
    messages: [
      createAssistantMessage([
        { type: "server_tool_use", raw: replay.replayBlock.raw },
      ]),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(serialized[0].content[0].type, "server_tool_use");
  assertEquals(serialized[0].content[0].id, "srvtoolu_1");
  assertEquals(serialized[0].content[0].input, { query: "python" });
});

test("AnthropicConvertMessagesPreservesRawReplayBlock", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("claude-test"),
  ]);
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      createAssistantMessage([
        {
          type: "tool_reference",
          raw: { type: "tool_reference", tool_name: "read" },
        },
      ]),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(serialized[0].content[0], {
    type: "tool_reference",
    tool_name: "read",
  });
});

test("AnthropicToolReferenceAndAdditionReplay", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("claude-test"),
  ]);
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      {
        role: "user",
        contents: [{ type: "tool_reference", toolName: "read" }],
        timestamp: new Date(),
      },
      {
        role: "assistant",
        contents: [{ type: "tool_addition", toolName: "write" }],
        timestamp: new Date(),
      },
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(serialized[0].content[0], {
    type: "tool_reference",
    tool_name: "read",
  });
  assertEquals(serialized[1].content[0], {
    type: "tool_addition",
    tool: { type: "tool_reference", tool_name: "write" },
  });
});

test("AnthropicToolResultCarriesToolReference", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("claude-test"),
  ]);
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      createToolResultMessage("call-1", "read", "loaded", false, [
        { type: "text", text: "loaded" },
        { type: "tool_reference", toolName: "read" },
      ]),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assert(Array.isArray(serialized[0].content));
  const blocks = serialized[0].content[0].content as Array<
    Record<string, unknown>
  >;
  assertEquals(blocks.length, 2);
  assertEquals(blocks[0], { type: "text", text: "loaded" });
  assertEquals(blocks[1], { type: "tool_reference", tool_name: "read" });
});

test("AnthropicReplaysSignedThinkingWithToolCall", () => {
  const p = createAnthropicProvider("fake-key", "https://api.anthropic.com", [
    m("claude-test"),
  ]);
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      createUserMessage("hi"),
      createAssistantMessage([
        { type: "thinking", thinking: "plan", signature: "sig" },
        {
          type: "toolCall",
          toolCall: {
            id: "call_1",
            name: "read",
            arguments: { path: "a" },
          },
        },
      ]),
      createToolResultMessage("call_1", "read", "ok", false),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  const assistant = serialized[1];
  assertEquals(assistant.role, "assistant");
  assertEquals(assistant.content[0], {
    type: "thinking",
    thinking: "plan",
    signature: "sig",
  });
  assertEquals(assistant.content[1].type, "tool_use");
  assertEquals(assistant.content[1].id, "call_1");
  assertEquals(serialized[2].role, "user");
  assertEquals(serialized[2].content[0].type, "tool_result");
});

test("ResolveAnthropicModelsDefaults", () => {
  const models = resolveAnthropicModels(null);
  assertEquals(models.length, 4);
  assertEquals(models[0].id, "claude-sonnet-4-20250514");
  assertEquals(models[0].provider, "anthropic");
});

test("ResolveAnthropicModelsFromConfig", () => {
  const models = resolveAnthropicModels({
    models: [{ id: "custom", name: "Custom", reasoning: true }],
  });
  assertEquals(models.length, 1);
  assertEquals(models[0].id, "custom");
  assertEquals(models[0].input, ["text", "image"]);
});

// ─── DeepSeek official channel compatibility ────────────────────────────────

test("AnthropicDeepSeekHostedWebTools", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("deepseek-flash", { reasoning: true })],
    'data: {"type":"message_stop"}\n',
    bodies,
    undefined,
    "https://api.deepseek.com/anthropic",
  );
  const req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "deepseek-flash",
      messages: [createUserMessage("search")],
      tools: [
        {
          name: "web_search",
          description: "",
          kind: "hosted",
          providerType: "anthropic-messages",
        },
        {
          name: "deepseek_web_search",
          description: "",
          kind: "hosted",
          providerType: "anthropic-messages",
        },
        {
          name: "deepseek_read_url",
          description: "",
          kind: "hosted",
          providerType: "anthropic-messages",
        },
        {
          name: "openai_responses_web_search",
          description: "",
          kind: "hosted",
          providerType: "openai-responses",
        },
        {
          name: "read",
          description: "",
          parameters: { type: "object" },
          deferLoading: true,
        },
        { name: "find", description: "", parameters: { type: "object" } },
      ],
      responseOptions: {
        toolChoice: { type: "function", name: "find" },
      },
    },
    bodies,
  );
  const tools = req["tools"] as Array<Record<string, unknown>>;
  assertEquals(tools.length, 4);
  assertEquals(tools[0]["type"], "deepseek_web_search");
  assertEquals(tools[0]["name"], "deepseek_web_search");
  assertEquals(tools[1]["type"], "deepseek_read_url");
  assertEquals(tools[1]["name"], "deepseek_read_url");
  assertEquals(tools[2]["name"], "read");
  assertEquals(tools[2]["defer_loading"], undefined);
  assertEquals(tools[3]["name"], "find_files");
  const choice = req["tool_choice"] as Record<string, unknown>;
  assertEquals(choice["type"], "tool");
  assertEquals(choice["name"], "find_files");
});

test("AnthropicDeepSeekToolResultImageInsideContent", () => {
  const p = createAnthropicProvider(
    "fake-key",
    "https://api.deepseek.com/anthropic",
    [m("deepseek-flash")],
  );
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      createToolResultMessage("toolu_1", "read", "first", false),
      createToolResultMessage("toolu_2", "screenshot", "second", false, [
        { type: "text", text: "second" },
        {
          type: "image",
          image: { mimeType: "image/png", data: "abc123" },
        },
      ]),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(serialized.length, 1);
  const blocks = serialized[0].content;
  assertEquals(blocks.length, 2);
  const toolContent = blocks[1]["content"] as Array<Record<string, unknown>>;
  assertEquals(toolContent.length, 2);
  assertEquals(toolContent[0]["type"], "text");
  assertEquals(toolContent[1]["type"], "image");
});

test("AnthropicDeepSeekDocumentSources", () => {
  const p = createAnthropicProvider(
    "fake-key",
    "https://api.deepseek.com/anthropic",
    [m("deepseek-flash")],
  );
  const inline = p.convertMessages({
    ...abortParams(),
    messages: [
      {
        role: "user",
        contents: [
          {
            type: "file",
            file: {
              data: "aGVsbG8=",
              mimeType: "text/plain",
              title: "notes",
            },
          },
        ],
        timestamp: new Date(),
      },
    ],
  });
  const inlineJson = JSON.parse(JSON.stringify(inline)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  const doc = inlineJson[0].content[0];
  assertEquals(doc["type"], "document");
  assertEquals(doc["title"], "notes");
  assertEquals(doc["source"], {
    type: "text",
    media_type: "text/plain",
    data: "hello",
  });

  const byId = p.convertMessages({
    ...abortParams(),
    messages: [
      {
        role: "user",
        contents: [
          {
            type: "file",
            file: { id: "file_123", mimeType: "application/pdf" },
          },
        ],
        timestamp: new Date(),
      },
    ],
  });
  const byIdJson = JSON.parse(JSON.stringify(byId)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(byIdJson[0].content[0]["source"], {
    type: "file",
    file_id: "file_123",
  });
});

test("AnthropicDeepSeekAssistantImageReplaced", () => {
  const p = createAnthropicProvider(
    "fake-key",
    "https://api.deepseek.com/anthropic",
    [m("deepseek-flash")],
  );
  const messages = p.convertMessages({
    ...abortParams(),
    messages: [
      createAssistantMessage([
        {
          type: "image",
          image: { mimeType: "image/png", data: "aW1n" },
        },
      ]),
    ],
  });
  assertEquals(messages[0].content, "[Unsupported Image]");
});

test("AnthropicDeepSeekRequestExtensions", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("deepseek-flash", { reasoning: true })],
    'data: {"type":"message_stop"}\n',
    bodies,
    undefined,
    "https://api.deepseek.com/anthropic",
  );
  const req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "deepseek-flash",
      messages: [createUserMessage("hi")],
      stopSequences: ["END", ""],
      userId: "user-123",
      safetyCheck: "high",
    },
    bodies,
  );
  assertEquals(req["stop_sequences"], ["END"]);
  assertEquals(req["metadata"], { user_id: "user-123" });
  assertEquals(req["safety_check"], { level: "high" });
});

test("AnthropicDeepSeekThinkingKeepsTopP", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("deepseek-flash", { reasoning: true })],
    'data: {"type":"message_stop"}\n',
    bodies,
    undefined,
    "https://api.deepseek.com/anthropic",
  );
  const req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "deepseek-flash",
      messages: [createUserMessage("hi")],
      thinkingLevel: thinkingHigh,
      temperature: 0.7,
      topP: 0.96,
    },
    bodies,
  );
  assertEquals(req["temperature"], undefined);
  assertEquals(req["top_p"], 0.96);
});

test("AnthropicDeepSeekLegacyModelIDsMapToCanonical", async () => {
  for (const legacy of ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
    const bodies: CapturedRequest[] = [];
    const p = createMockAnthropicProvider(
      [m(legacy, { reasoning: true })],
      'data: {"type":"message_stop"}\n',
      bodies,
      undefined,
      "https://api.deepseek.com/anthropic",
    );
    const req = await captureBody(
      p,
      {
        ...abortParams(),
        modelId: legacy,
        messages: [createUserMessage("hi")],
      },
      bodies,
    );
    assertEquals(req["model"], "deepseek-flash");
  }
});

test("AnthropicDeepSeekToolAliasesInHistoryAndStream", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("deepseek-flash", { reasoning: true })],
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"find_files","input":{}}}\n' +
      'data: {"type":"content_block_stop","index":0}\n' +
      'data: {"type":"message_stop"}\n',
    bodies,
    undefined,
    "https://api.deepseek.com/anthropic",
  );
  const tools = [
    { name: "find", description: "", parameters: { type: "object" } },
    {
      name: "deepseek_web_search",
      description: "",
      kind: "hosted",
      providerType: "anthropic-messages",
    },
  ];
  const messages = p.convertMessages({
    ...abortParams(),
    tools,
    messages: [
      createAssistantMessage([
        {
          type: "toolCall",
          toolCall: {
            id: "call-1",
            name: "find",
            arguments: { pattern: "*.go" },
          },
        },
      ]),
    ],
  });
  const serialized = JSON.parse(JSON.stringify(messages)) as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  assertEquals(serialized[0].content[0]["type"], "tool_use");
  assertEquals(serialized[0].content[0]["name"], "find_files");

  const events = await chatAndCollect(p, {
    ...abortParams(),
    modelId: "deepseek-flash",
    messages: [createUserMessage("hi")],
    tools,
  });
  const call = events.find((e) => e.type === streamToolCall)?.toolCall;
  assert(call !== undefined);
  assertEquals(call!.name, "find");
});

test("AnthropicDeferredToolsRequireOneLoaded", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("mock")],
    'data: {"type":"message_stop"}\n',
    bodies,
  );
  const req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("hi")],
      tools: [
        {
          name: "first",
          description: "",
          parameters: { type: "object" },
          deferLoading: true,
        },
        {
          name: "second",
          description: "",
          parameters: { type: "object" },
          deferLoading: true,
        },
      ],
    },
    bodies,
  );
  const tools = req["tools"] as Array<Record<string, unknown>>;
  assertEquals(tools.length, 2);
  assertEquals(tools[0]["defer_loading"], undefined);
  assertEquals(tools[1]["defer_loading"], true);
});

test("AnthropicServerToolUsageUsesFinalMessageDelta", async () => {
  const sse =
    'data: {"type":"message_start","message":{"id":"msg","content":[]}}\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":12,"output_tokens":4,"server_tool_use":{"web_search_requests":2,"tool_search":1}}}\n' +
    'data: {"type":"message_stop"}\n';
  const p = createMockAnthropicProvider([m("mock")], sse);
  const u = mustUsage(
    await chatAndCollect(p, {
      ...abortParams(),
      modelId: "mock",
      messages: [createUserMessage("hi")],
    }),
  );
  assertEquals(u.serverToolUse, {
    webSearchRequests: 2,
    toolSearch: 1,
    toolFetchRequests: 0,
  });
});

test("AnthropicProviderRequestDefaults", async () => {
  const bodies: CapturedRequest[] = [];
  const p = createMockAnthropicProvider(
    [m("deepseek-flash", { reasoning: true })],
    'data: {"type":"message_stop"}\n',
    bodies,
    undefined,
    "https://api.deepseek.com/anthropic",
  );
  p.setRequestDefaults({
    stopSequences: ["END"],
    userId: "preset-user",
    safetyCheck: "high",
  });
  const req = await captureBody(
    p,
    {
      ...abortParams(),
      modelId: "deepseek-flash",
      messages: [createUserMessage("hi")],
    },
    bodies,
  );
  assertEquals(req["stop_sequences"], ["END"]);
  assertEquals(req["metadata"], { user_id: "preset-user" });
  assertEquals(req["safety_check"], { level: "high" });
});
