// Focused tests for internal <-> public content-block conversion. Provider
// replay blocks (redacted thinking, tool references, hosted tool items) must
// survive the bridge unchanged or a tool continuation can lose its think
// content or be rejected by the provider.

import { assert, assertEquals } from "../compat/assert.ts";
import { type ContentBlock, type Usage } from "../provider/types.ts";
import {
  chatParamsFromPublic,
  chatParamsToPublic,
  contentBlockFromPublic,
  contentBlockToPublic,
  usageToPublic,
} from "./bridge.ts";
import { test } from "#testing";

test("bridge round-trips redacted thinking data", () => {
  const block: ContentBlock = { type: "redacted_thinking", data: "opaque" };
  const pub = contentBlockToPublic(block);
  assertEquals(pub.type, "redacted_thinking");
  assertEquals(pub.data, "opaque");
  const back = contentBlockFromPublic(pub);
  assertEquals(back.type, "redacted_thinking");
  assertEquals(back.data, "opaque");
});

test("bridge round-trips provider-native replay blocks", () => {
  const raw = {
    type: "server_tool_use",
    id: "srvtoolu_1",
    name: "web_search",
    input: { query: "python" },
  };
  const pub = contentBlockToPublic({ type: "server_tool_use", raw });
  assert(pub.raw instanceof Uint8Array);
  assertEquals(JSON.parse(new TextDecoder().decode(pub.raw!)), raw);
  const back = contentBlockFromPublic(pub);
  assertEquals(back.type, "server_tool_use");
  assertEquals(back.raw, raw);
});

test("bridge round-trips tool reference names", () => {
  const pub = contentBlockToPublic({
    type: "tool_reference",
    toolName: "read",
  });
  assertEquals(pub.toolName, "read");
  const back = contentBlockFromPublic(pub);
  assertEquals(back.type, "tool_reference");
  assertEquals(back.toolName, "read");
});

test("bridge preserves server tool usage counters", () => {
  const usage: Usage = {
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 12,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    serverToolUse: {
      webSearchRequests: 3,
      toolSearch: 1,
      toolFetchRequests: 2,
    },
  };
  const pub = usageToPublic(usage);
  assertEquals(pub?.serverToolUse, {
    webSearchRequests: 3,
    toolSearch: 1,
    toolFetchRequests: 2,
  });
});

test("bridge round-trips chat param extensions and deferred tools", () => {
  const internal = chatParamsFromPublic({
    messages: [],
    systemPrompt: "",
    thinkingLevel: "off",
    maxTokens: 0,
    modelId: "m",
    stopSequences: ["END"],
    userId: "user-1",
    safetyCheck: "high",
    tools: [
      {
        name: "read",
        description: "",
        kind: "function",
        deferLoading: true,
      },
    ],
  });
  assertEquals(internal.stopSequences, ["END"]);
  assertEquals(internal.userId, "user-1");
  assertEquals(internal.safetyCheck, "high");
  assertEquals(internal.tools?.[0]?.deferLoading, true);
  const back = chatParamsToPublic(internal);
  assertEquals(back.stopSequences, ["END"]);
  assertEquals(back.userId, "user-1");
  assertEquals(back.safetyCheck, "high");
  assertEquals(back.tools?.[0]?.deferLoading, true);
});
