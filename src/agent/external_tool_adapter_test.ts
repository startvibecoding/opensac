// Focused tests for the public ExternalTool -> internal Tool adapter.

import { assert, assertEquals, assertRejects } from "../compat/assert.ts";
import {
  type ExternalTool,
  type ExternalToolPromptInfo,
} from "../../sdk/agent/external_tool.ts";
import {
  contentBlocksToProvider,
  createExternalToolAdapter,
} from "./external_tool_adapter.ts";
import { test } from "#testing";

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

test("external adapter maps name/description and snippet fallback", () => {
  const tool: ExternalTool = {
    name: () => "host_tool",
    description: () => "does host things",
    parameters: () => encode({ type: "object", properties: {} }),
    execute: () => Promise.resolve({ text: "ok" }),
  };
  const adapted = createExternalToolAdapter(tool);
  assertEquals(adapted.name(), "host_tool");
  assertEquals(adapted.description(), "does host things");
  assertEquals(adapted.promptSnippet(), "does host things");
  assertEquals(adapted.promptGuidelines(), []);
});

test("external adapter honors prompt info interface", () => {
  const tool: ExternalTool & ExternalToolPromptInfo = {
    name: () => "host_tool",
    description: () => "does host things",
    parameters: () => encode({ type: "object" }),
    execute: () => Promise.resolve({ text: "ok" }),
    promptSnippet: () => "short",
    promptGuidelines: () => ["one", "two"],
  };
  const adapted = createExternalToolAdapter(tool);
  assertEquals(adapted.promptSnippet(), "short");
  assertEquals(adapted.promptGuidelines(), ["one", "two"]);
});

test("external adapter defaults empty parameters", () => {
  const tool: ExternalTool = {
    name: () => "t",
    description: () => "d",
    parameters: () => new Uint8Array(),
    execute: () => Promise.resolve({ text: "" }),
  };
  const adapted = createExternalToolAdapter(tool);
  assertEquals(adapted.parameters(), { type: "object", properties: {} });
});

test("external adapter maps results and errors", async () => {
  const ok: ExternalTool = {
    name: () => "t",
    description: () => "d",
    parameters: () => encode({ type: "object" }),
    execute: () => Promise.resolve({ text: "hello" }),
  };
  const req = { signal: undefined };
  assertEquals(await createExternalToolAdapter(ok).execute(req, {}), {
    text: "hello",
  });

  const failing: ExternalTool = {
    name: () => "t",
    description: () => "d",
    parameters: () => encode({ type: "object" }),
    execute: () => Promise.resolve({ text: "", isError: true }),
  };
  await assertRejects(
    async () => {
      await createExternalToolAdapter(failing).execute(req, {});
    },
    Error,
    "tool reported an error",
  );
});

test("external adapter maps image contents", async () => {
  const tool: ExternalTool = {
    name: () => "t",
    description: () => "d",
    parameters: () => encode({ type: "object" }),
    execute: () =>
      Promise.resolve({
        text: "with image",
        contents: [
          {
            type: "image",
            image: { mimeType: "image/png", data: "AAAA" },
          },
        ],
      }),
  };
  const result = await createExternalToolAdapter(tool).execute(
    { signal: undefined },
    {},
  );
  assert(result.contents != null);
  assertEquals(result.contents![0].type, "image");
  assertEquals(result.contents![0].image?.data, "AAAA");
});

test("external adapter preserves replay content fields", () => {
  const blocks = contentBlocksToProvider([
    { type: "redacted_thinking", data: "opaque" },
    { type: "tool_reference", toolName: "read" },
    {
      type: "server_tool_use",
      raw: encode({ type: "server_tool_use", id: "s1" }),
    },
  ]);
  assertEquals(blocks[0].data, "opaque");
  assertEquals(blocks[1].toolName, "read");
  assertEquals(blocks[2].raw, { type: "server_tool_use", id: "s1" });
});
