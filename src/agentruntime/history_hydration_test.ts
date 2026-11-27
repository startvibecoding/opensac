// Regression: a freshly built Agent in an existing session must be hydrated
// with the replayed conversation history before the next user message, or the
// follow-up turn loses all prior context.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assert, assertEquals } from "../compat/assert.ts";
import { closeAll } from "../db/mod.ts";
import { Builder, SessionRuntime } from "./session_runtime.ts";
import { SOURCE_TUI } from "./source.ts";
import { createSession } from "./session_lifecycle.ts";
import { create } from "../provider/factory/factory.ts";
import {
  defaultSettings,
  sandboxLevelFromSettings,
} from "../config/settings.ts";
import { createUserMessage } from "../provider/types.ts";
import { test } from "#testing";

// Each case owns a temp session store: a session manager defaults to the
// user's real config directory, and a test must never read or write it.
async function withSessionDirs(
  body: (workDir: string, sessionDir: string) => Promise<void>,
): Promise<void> {
  const workDir = await nodeRuntime.makeTempDir();
  const sessionDir = await nodeRuntime.makeTempDir();
  try {
    await body(workDir, sessionDir);
  } finally {
    // Close the cached handles before deleting the directory they live in.
    closeAll();
    await nodeRuntime.remove(workDir, { recursive: true });
    await nodeRuntime.remove(sessionDir, { recursive: true });
  }
}

test("buildAgent hydrates the agent with prior session messages", async () => {
  await withSessionDirs(async (workDir, sessionDir) => {
    const settings = defaultSettings();
    const manager = createSession({ workDir, sessionDir });

    // Seed one persisted user turn.
    manager.appendMessages([createUserMessage("remember the number 42")]);

    const runtime: SessionRuntime = await new Builder(
      settings,
      sandboxLevelFromSettings(settings),
    ).build(undefined, {
      source: SOURCE_TUI,
      workDir,
      workflows: false,
      browser: false,
      artifactEnabled: false,
      manager,
    });

    try {
      const providerName = settings.defaultProvider ?? "";
      const modelID = settings.defaultModel ?? "";
      const created = create(settings, providerName, modelID, {
        requireModel: true,
      });
      runtime.configureSession(
        created.provider,
        providerName,
        created.model,
        "yolo",
        "off",
      );

      const agent = runtime.buildAgent({
        provider: created.provider,
        providerName,
        model: created.model,
        settings,
        id: "lead",
        hydrateHistory: true,
      });

      const messages = agent.getMessages();
      assert(
        messages.some((m) =>
          (m.content ?? "").includes("remember the number 42"),
        ),
        "prior user message missing from the built agent",
      );

      // The hydrated entry IDs keep the runtime-owned user-entry fence aligned.
      const [, entryIDs] = agent.getHistoryState();
      assert(entryIDs.length === messages.length);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("buildAgent without hydrateHistory leaves history empty", async () => {
  await withSessionDirs(async (workDir, sessionDir) => {
    const settings = defaultSettings();
    const manager = createSession({ workDir, sessionDir });
    manager.appendMessages([createUserMessage("earlier turn")]);

    const runtime: SessionRuntime = await new Builder(
      settings,
      sandboxLevelFromSettings(settings),
    ).build(undefined, {
      source: SOURCE_TUI,
      workDir,
      workflows: false,
      browser: false,
      artifactEnabled: false,
      manager,
    });

    try {
      const providerName = settings.defaultProvider ?? "";
      const modelID = settings.defaultModel ?? "";
      const created = create(settings, providerName, modelID, {
        requireModel: true,
      });
      runtime.configureSession(
        created.provider,
        providerName,
        created.model,
        "yolo",
        "off",
      );

      // Default (no hydrateHistory) matches ACP behavior: they replay
      // history themselves after the build.
      const agent = runtime.buildAgent({
        provider: created.provider,
        providerName,
        model: created.model,
        settings,
        id: "lead",
      });
      assertEquals(agent.getMessages().length, 0);
    } finally {
      await runtime.shutdown();
    }
  });
});
