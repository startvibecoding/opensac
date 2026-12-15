// DeepSeek official Responses endpoint compatibility tests.

import { assert, assertEquals } from "../../compat/assert.ts";
import {
  type ChatParams,
  createUserMessage,
  type Message,
  type Model,
  type ToolDefinition,
} from "../types.ts";
import { createOpenAIProvider, type Provider } from "./provider.ts";
import {
  buildResponsesRequest,
  convertResponsesInput,
  convertResponsesUsage,
} from "./responses.ts";
import {
  responsesCapabilityReport,
  validateResponsesCapabilities,
} from "./responses_config.ts";
import { sanitizeDeepSeekResponsesRequest } from "./responses_deepseek.ts";
import { test } from "#testing";

function model(id: string): Model {
  return {
    id,
    name: id,
    provider: "openai",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
  };
}

function params(overrides: Partial<ChatParams> = {}): ChatParams {
  return {
    messages: [],
    systemPrompt: "",
    thinkingLevel: "",
    maxTokens: 0,
    modelId: "deepseek-flash",
    ...overrides,
  };
}

function deepSeekProvider(): Provider {
  const p = createOpenAIProvider("fake-key", "https://api.deepseek.com", [
    model("deepseek-flash"),
  ]);
  p.setUseResponsesAPI(true);
  return p;
}

function hasDiagnostic(
  diagnostics: Array<Record<string, unknown>> | undefined,
  reason: string,
): boolean {
  return (diagnostics ?? []).some((d) => d["reason"] === reason);
}

test("DeepSeekResponsesPrioritizesHostedWebSearchOverReservedFunctions", () => {
  const p = deepSeekProvider();
  const tools: ToolDefinition[] = [
    { name: "read", description: "", kind: "function" },
    { name: "grep", description: "", kind: "function" },
    { name: "find", description: "", kind: "function" },
    { name: "plan", description: "", kind: "function" },
    {
      name: "openai_responses_web_search",
      description: "",
      kind: "hosted",
      providerType: "openai-responses",
    },
  ];
  const req = buildResponsesRequest(
    p,
    params({ messages: [createUserMessage("find files")], tools }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  let hosted = false;
  let foundFind = false;
  let foundAlias = false;
  for (const tool of req.tools ?? []) {
    if (tool.type === "deepseek_web_search") hosted = true;
    if (tool.type === "function" && tool.name === "find") foundFind = true;
    if (tool.type === "function" && tool.name === "find_files") {
      foundAlias = true;
    }
  }
  assert(hosted, "hosted web search must win");
  assert(!foundFind, "reserved find must not be declared");
  assert(foundAlias, "conflicting find must be aliased to find_files");
});

test("DeepSeekResponsesKeepsHostedWebSearchWithoutConflictingTools", () => {
  const p = deepSeekProvider();
  const tools: ToolDefinition[] = [
    { name: "read", description: "", kind: "function" },
    {
      name: "openai_responses_web_search",
      description: "",
      kind: "hosted",
      providerType: "openai-responses",
    },
  ];
  const req = buildResponsesRequest(
    p,
    params({ messages: [createUserMessage("search the web")], tools }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  const hosted = (req.tools ?? []).filter(
    (t) => t.type === "deepseek_web_search",
  );
  assertEquals(hosted.length, 1);
});

test("DeepSeekResponsesOmitsDocumentedUnsupportedFields", () => {
  const p = deepSeekProvider();
  p.setResponsesConfig({
    store: true,
    conversation: "conv-1",
    stateMode: "conversation",
    truncation: "auto",
    background: true,
    include: ["reasoning.encrypted_content"],
    serviceTier: "priority",
    safetyIdentifier: "user-1",
    metadata: { tenant: "opensac" },
    promptCacheKey: "stable-key",
    toolControl: { parallel: false, maxCalls: 9 },
  });
  const req = buildResponsesRequest(
    p,
    params({
      messages: [createUserMessage("hi")],
      responseOptions: {
        previousResponseId: "resp_prev",
        parallelTools: false,
      },
    }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    true,
  );
  assertEquals(req.store, undefined);
  assert((req.conversation ?? "") === "");
  assertEquals(req.previous_response_id, undefined);
  assertEquals(req.truncation, undefined);
  assertEquals(req.background, false);
  assertEquals(req.include, undefined);
  assertEquals(req.metadata, undefined);
  assertEquals(req.service_tier, undefined);
  assertEquals(req.safety_identifier, undefined);
  assertEquals(req.prompt_cache_key, undefined);
  assertEquals(req.parallel_tool_calls, undefined);
  assertEquals(req.max_tool_calls, undefined);
  for (const reason of [
    "deepseek_stateless_responses",
    "deepseek_background_not_supported",
    "deepseek_include_not_supported",
    "deepseek_metadata_not_supported",
    "deepseek_service_tier_not_supported",
    "deepseek_safety_identifier_not_supported",
    "deepseek_automatic_context_cache",
    "deepseek_parallel_tools_always_on",
    "deepseek_max_tool_calls_ignored",
  ]) {
    assert(
      hasDiagnostic(req.diagnostics, reason),
      `missing diagnostic ${reason}`,
    );
  }
});

test("DeepSeekResponsesSanitizesAssistantImagesAndFileReferences", () => {
  const p = deepSeekProvider();
  const messages: Message[] = [
    {
      role: "assistant",
      contents: [
        { type: "text", text: "previous" },
        {
          type: "image",
          image: { mimeType: "image/png", data: "AAAA" },
        },
      ],
      timestamp: new Date(),
    },
    {
      role: "user",
      contents: [
        {
          type: "file",
          file: {
            url: "https://example.test/report.pdf",
            filename: "report.pdf",
          },
        },
      ],
      timestamp: new Date(),
    },
  ];
  const req = buildResponsesRequest(
    p,
    params({
      messages,
      responseOptions: {
        replayItems: [
          {
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: "old" },
              {
                type: "input_image",
                image_url: "data:image/png;base64,AAAA",
              },
            ],
          },
          { type: "item_reference", id: "item_1" },
        ],
      },
    }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  assertEquals(req.input.length, 1);
  const encoded = JSON.stringify(req.input);
  assert(!encoded.includes("input_image"));
  assert(!encoded.includes("input_file"));
  assert(encoded.includes("old"));
  assert(hasDiagnostic(req.diagnostics, "deepseek_input_item_incompatible"));
});

test("DeepSeekResponsesSanitizesTypedInputItems", () => {
  const p = deepSeekProvider();
  const req = buildResponsesRequest(
    p,
    params({
      messages: [
        {
          role: "assistant",
          contents: [
            { type: "text", text: "previous" },
            {
              type: "image",
              image: { mimeType: "image/png", data: "AAAA" },
            },
          ],
          timestamp: new Date(),
        },
        {
          role: "user",
          contents: [
            {
              type: "file",
              file: {
                url: "https://example.test/report.pdf",
                filename: "report.pdf",
              },
            },
          ],
          timestamp: new Date(),
        },
      ],
    }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  assertEquals(req.input.length, 1);
  const encoded = JSON.stringify(req.input);
  assert(!encoded.includes("input_image"));
  assert(!encoded.includes("input_file"));
  assert(encoded.includes("previous"));
  assert(hasDiagnostic(req.diagnostics, "deepseek_input_item_incompatible"));
});

test("DeepSeekResponsesMapsRetiredModelIDs", () => {
  const p = deepSeekProvider();
  for (const legacy of [
    "deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp",
    "DeepSeek-V4-Flash-Vision-Exp",
  ]) {
    assertEquals(p.responsesModelID(legacy), "deepseek-flash");
  }
  assertEquals(p.responsesModelID("deepseek-v4-pro"), "deepseek-v4-pro");
  const gateway = createOpenAIProvider(
    "fake-key",
    "https://gateway.example/v1",
    [model("deepseek-v4-flash")],
  );
  gateway.setUseResponsesAPI(true);
  assertEquals(
    gateway.responsesModelID("deepseek-v4-flash"),
    "deepseek-v4-flash",
  );
});

test("DeepSeekResponsesCapabilityReportMatchesCompatibilityProfile", () => {
  const p = deepSeekProvider();
  const report = responsesCapabilityReport(p, "deepseek-v4-flash");
  assertEquals(report.modelId, "deepseek-flash");
  assertEquals(report.supportsPreviousResponse, false);
  assertEquals(report.supportsConversation, false);
  assertEquals(report.supportsBackground, false);
  assertEquals(report.supportsServiceTier, false);
  assertEquals(report.supportsParallelTools, false);
  assertEquals(report.supportedInclude.length, 0);
  for (const event of [
    "response.web_search_call.in_progress",
    "response.web_search_call.searching",
    "response.web_search_call.completed",
  ]) {
    assert(report.supportedEvents.includes(event));
  }
  for (const item of ["tool_search_call", "tool_search_output"]) {
    assert(report.supportedItems.includes(item));
  }
});

test("DeepSeekResponsesValidationRejectsStatefulModesAndBackground", () => {
  for (const cfg of [
    { stateMode: "previous_response_id" },
    { stateMode: "conversation", conversation: "conv-1" },
    { background: true },
  ]) {
    const p = deepSeekProvider();
    p.setResponsesConfig(cfg);
    assert(
      (() => {
        try {
          validateResponsesCapabilities(
            p,
            p.getModel("deepseek-flash"),
            params(),
          );
          return false;
        } catch {
          return true;
        }
      })(),
    );
  }
});

test("DeepSeekResponsesHostedToolReservedNames", () => {
  const p = deepSeekProvider();
  const hosted: ToolDefinition[] = [
    {
      name: "openai_responses_web_search",
      description: "",
      kind: "hosted",
      providerType: "openai-responses",
    },
  ];
  assert(p.hostedToolReservedNames(hosted).includes("find"));
  const gateway = createOpenAIProvider(
    "fake-key",
    "https://gateway.example/v1",
    [model("deepseek-flash")],
  );
  gateway.setUseResponsesAPI(true);
  assertEquals(gateway.hostedToolReservedNames(hosted).length, 0);
});

test("DeepSeekResponsesAcceptsHostedWebToolsAndSafetyCheck", () => {
  const p = deepSeekProvider();
  const tools: ToolDefinition[] = [
    {
      name: "deepseek_web_search",
      description: "",
      kind: "hosted",
      providerType: "openai-responses",
    },
    {
      name: "deepseek_read_url",
      description: "",
      kind: "hosted",
      providerType: "openai-responses",
    },
  ];
  const req = buildResponsesRequest(
    p,
    params({
      messages: [createUserMessage("hi")],
      safetyCheck: "high",
      tools,
    }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  assertEquals(req.safety_check, { level: "high" });
  const types = new Set((req.tools ?? []).map((t) => t.type));
  assert(types.has("deepseek_web_search"));
  assert(types.has("deepseek_read_url"));
  assert(
    (() => {
      try {
        buildResponsesRequest(
          p,
          params({
            messages: [createUserMessage("hi")],
            safetyCheck: "unsupported",
            tools,
          }),
          "deepseek-flash",
          p.getModel("deepseek-flash"),
          true,
          false,
        );
        return false;
      } catch {
        return true;
      }
    })(),
  );
});

test("NonDeepSeekResponsesIgnoresDeepSeekSafetyCheck", () => {
  const p = createOpenAIProvider("fake-key", "https://api.openai.com/v1", [
    model("gpt-test"),
  ]);
  p.setUseResponsesAPI(true);
  const req = buildResponsesRequest(
    p,
    params({
      modelId: "gpt-test",
      messages: [createUserMessage("hi")],
      safetyCheck: "high",
    }),
    "gpt-test",
    p.getModel("gpt-test"),
    true,
    false,
  );
  assertEquals(req.safety_check, undefined);
});

test("ResponsesUsageMapsServerToolUse", () => {
  const usage = convertResponsesUsage({
    input_tokens: 10,
    output_tokens: 4,
    total_tokens: 14,
    server_tool_use: {
      web_search_requests: 2,
      tool_search: 1,
      tool_fetch_requests: 3,
    },
  });
  assertEquals(usage?.serverToolUse, {
    webSearchRequests: 2,
    toolSearch: 1,
    toolFetchRequests: 3,
  });
});

test("DeepSeekResponsesToolAliasesInHistory", () => {
  const p = deepSeekProvider();
  const items = convertResponsesInput(
    p,
    params({
      tools: [
        { name: "find", description: "", kind: "function" },
        {
          name: "deepseek_web_search",
          description: "",
          kind: "hosted",
          providerType: "openai-responses",
        },
      ],
      messages: [
        {
          role: "assistant",
          contents: [
            {
              type: "toolCall",
              toolCall: {
                id: "call-1",
                name: "find",
                arguments: { pattern: "*.go" },
              },
            },
          ],
          timestamp: new Date(),
        },
      ],
    }),
  );
  assert(
    items.some(
      (item) => item.type === "function_call" && item.name === "find_files",
    ),
  );
});

test("ResponsesProviderSafetyCheckDefaults", () => {
  const p = deepSeekProvider();
  p.setRequestDefaults({
    stopSequences: [],
    userId: "",
    safetyCheck: "high",
  });
  const req = buildResponsesRequest(
    p,
    params({ messages: [createUserMessage("hi")] }),
    "deepseek-flash",
    p.getModel("deepseek-flash"),
    true,
    false,
  );
  assertEquals(req.safety_check, { level: "high" });
});

test("NonDeepSeekResponsesKeepsConfiguredFields", () => {
  const p = createOpenAIProvider("fake-key", "https://api.openai.com/v1", [
    model("gpt-test"),
  ]);
  p.setUseResponsesAPI(true);
  p.setResponsesConfig({
    store: true,
    include: ["reasoning.encrypted_content"],
    metadata: { tenant: "opensac" },
    serviceTier: "priority",
  });
  const req = buildResponsesRequest(
    p,
    params({
      modelId: "gpt-test",
      messages: [createUserMessage("hi")],
    }),
    "gpt-test",
    p.getModel("gpt-test"),
    true,
    false,
  );
  assertEquals(req.store, true);
  assertEquals(req.include, ["reasoning.encrypted_content"]);
  assertEquals(req.metadata, { tenant: "opensac" });
  assertEquals(req.service_tier, "priority");
});

test("SanitizeDeepSeekResponsesRequestNoopsForNonDeepSeek", () => {
  const req = buildResponsesRequest(
    createOpenAIProvider("k", "https://api.openai.com/v1", [model("gpt-test")]),
    params({ modelId: "gpt-test", messages: [createUserMessage("hi")] }),
    "gpt-test",
    model("gpt-test"),
    true,
    false,
  );
  assertEquals(
    sanitizeDeepSeekResponsesRequest("https://api.openai.com/v1", req),
    [],
  );
});
