// Session-level tests for the shared /model, /defaultModel, and /think flows:
// the provider → model picker, the chained thinking-level step, and the
// session-vs-default persistence boundary.

import { runtime } from "../platform/runtime.ts";
import { assertEquals, assertStringIncludes } from "../compat/assert.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";
import {
  createFakeTUIService,
  type TUIProviderCatalogEntry,
} from "./service.ts";
import { type KeyEvent } from "./keys.ts";
import { TUISession } from "./tui_session.ts";

function catalog(reasoning: boolean): TUIProviderCatalogEntry[] {
  return [
    {
      id: "test-provider",
      configured: true,
      isDefault: true,
      api: "openai-chat",
      baseUrl: "https://example.invalid",
      modelCount: reasoning ? 2 : 1,
      models: reasoning
        ? [
            { id: "test-model", name: "Test Model", reasoning: true },
            { id: "test-reasoning", name: "Reasoning", reasoning: true },
            { id: "test-plain", name: "Plain" },
          ]
        : [{ id: "test-model", name: "Test Model" }],
    },
  ];
}

function makeSession(reasoning = true): {
  session: TUISession;
  service: ReturnType<typeof createFakeTUIService>;
} {
  const service = createFakeTUIService({
    providerCatalog: catalog(reasoning),
  });
  const session = new TUISession(
    {
      provider: "test-provider",
      model: "",
      mode: "yolo",
      thinking: "",
      workDir: runtime.cwd(),
      version: "test",
      tuilang: "en",
    },
    service,
  );
  return { session, service };
}

function key(name: string): KeyEvent {
  return { type: "key", name } as KeyEvent;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test("/think opens the selector on a reasoning model and applies a level", async () => {
  const { session, service } = makeSession(true);
  try {
    await session.start();
    await session.handleSubmit("/think");
    assertEquals(session.dialogOpen, true);
    assertStringIncludes(session.dialogView(100), "Thinking Level");
    session.handleDialogKey(key("enter")); // medium (current)
    await settle();
    assertEquals(session.dialogOpen, false);
    assertEquals(session.thinkingLevel, "medium");
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "Thinking level set to: MEDIUM",
    );
    // Standalone /think never persists settings.
    assertEquals((await service.getSettings()).defaultThinkingLevel, undefined);
  } finally {
    await session.close();
  }
});

test("/think <level> validates and rejects a non-reasoning model", async () => {
  const { session } = makeSession(true);
  try {
    await session.start();
    await session.handleSubmit("/think low");
    assertEquals(session.thinkingLevel, "low");
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "Thinking level set to: LOW",
    );
    await session.handleSubmit("/think turbo");
    assertEquals(session.thinkingLevel, "low");
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "Invalid thinking level",
    );
  } finally {
    await session.close();
  }

  const plain = makeSession(false);
  try {
    await plain.session.start();
    await plain.session.handleSubmit("/think");
    assertEquals(plain.session.dialogOpen, false);
    assertStringIncludes(
      plain.session.controller.store.messages.join("\n"),
      "does not support thinking levels",
    );
  } finally {
    await plain.session.close();
  }
});

test("/model walks provider then model and chains into /think without persisting", async () => {
  const { session, service } = makeSession(true);
  try {
    await session.start();
    const before = await service.getSettings();
    await session.handleSubmit("/model");
    assertStringIncludes(session.dialogView(100), "Switch Model");
    session.handleDialogKey(key("enter")); // choose test-provider
    session.handleDialogKey(key("down")); // test-reasoning
    session.handleDialogKey(key("enter")); // confirm model
    await settle();
    assertEquals(session.modelID, "test-reasoning");
    assertEquals(session.dialogOpen, true, "reasoning model chains /think");
    assertStringIncludes(session.dialogView(100), "Thinking Level");
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "this run only",
    );
    const after = await service.getSettings();
    assertEquals(after.defaultProvider, before.defaultProvider);
    assertEquals(after.defaultModel, before.defaultModel);
    // Escape at the chained step keeps the model change and skips the level.
    session.handleDialogKey(key("escape"));
    await settle();
    assertEquals(session.dialogOpen, false);
    assertEquals(session.modelID, "test-reasoning");
  } finally {
    await session.close();
  }
});

test("/defaultModel chains into /think and persists both scoped defaults", async () => {
  const { session, service } = makeSession(true);
  try {
    await session.start();
    await session.handleSubmit("/defaultModel");
    assertStringIncludes(session.dialogView(100), "Set Default Model (global)");
    session.handleDialogKey(key("enter")); // provider
    session.handleDialogKey(key("down")); // test-reasoning
    session.handleDialogKey(key("enter")); // model
    await settle();
    assertEquals(session.modelID, "test-reasoning");
    assertEquals(session.dialogOpen, true);
    // Current thinking level is medium (index 3); move down to high.
    session.handleDialogKey(key("down"));
    session.handleDialogKey(key("enter"));
    await settle();
    assertEquals(session.dialogOpen, false);
    const saved = await service.getSettings();
    assertEquals(saved.defaultProvider, "test-provider");
    assertEquals(saved.defaultModel, "test-reasoning");
    assertEquals(saved.defaultThinkingLevel, "high");
    assertEquals(session.thinkingLevel, "high");
  } finally {
    await session.close();
  }
});

test("/model <id> keeps the direct switch and chains into /think", async () => {
  const { session } = makeSession(true);
  try {
    await session.start();
    await session.handleSubmit("/model test-reasoning");
    await settle();
    assertEquals(session.modelID, "test-reasoning");
    assertEquals(session.dialogOpen, true);
    assertStringIncludes(session.dialogView(100), "Thinking Level");
  } finally {
    await session.close();
  }
});
