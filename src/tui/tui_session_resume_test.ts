// Regression tests for `-c` / `-r` startup resume and the reprint of a resumed
// session's durable conversation.
//
// The bug these pin: both flags were parsed and then dropped, so the TUI always
// opened a brand-new empty session. A continuation is only credible when the
// user can see the history being continued, so the reprint is asserted here as
// part of the same contract, not as an optional extra.

import { runtime } from "../platform/runtime.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import {
  createFakeTUIService,
  type FakeTUIService,
  sessionNotResidentError,
} from "./service.ts";
import { isDirectoryTarget, TUISession } from "./tui_session.ts";
import { test } from "#testing";

/** Redirects the config dir so no test touches real user state. */
function isolateConfigDir(): { restore: () => void } {
  const dir = runtime.makeTempDirSync();
  const previous = runtime.env.get("OPENSAC_DIR");
  runtime.env.set("OPENSAC_DIR", dir);
  return {
    restore: () => {
      if (previous === undefined) runtime.env.delete("OPENSAC_DIR");
      else runtime.env.set("OPENSAC_DIR", previous);
      runtime.removeSync(dir, { recursive: true });
    },
  };
}

/** Builds one TUISession over a shared fake service. */
function newSession(
  service: FakeTUIService,
  resume: {
    continueLast?: boolean;
    resumeSession?: string;
    workDir?: string;
    mode?: string;
  } = {},
): TUISession {
  return new TUISession(
    {
      provider: "test-provider",
      model: "test-model",
      mode: resume.mode ?? "yolo",
      thinking: "",
      workDir: resume.workDir ?? "/project",
      version: "test",
      continueLast: resume.continueLast,
      resumeSession: resume.resumeSession,
    },
    service,
  );
}

/** The non-empty transcript rows a session has rendered so far. */
function rows(session: TUISession): string[] {
  return session.controller.store.messages.filter((row) => row !== "");
}

test("continueLast resumes the newest persisted session and reprints it", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();

    // An older conversation in the same directory.
    const older = newSession(service);
    await older.start();
    const olderId = older.currentSessionID();
    service.seedTranscript(olderId, [{ role: "user", text: "the older turn" }]);
    await older.close();

    // A newer conversation: `-c` must continue this one.
    const newest = newSession(service);
    await newest.start();
    const newestId = newest.currentSessionID();
    service.seedTranscript(newestId, [
      { role: "user", text: "why is the build red" },
      { role: "assistant", text: "because fmt failed" },
    ]);
    await newest.close();

    const resumed = newSession(service, { continueLast: true });
    await resumed.start();

    assertEquals(
      resumed.currentSessionID(),
      newestId,
      "-c continues the newest session instead of opening a new one",
    );
    assert(
      resumed.currentSessionID() !== olderId,
      "-c must not pick an older session",
    );
    const rendered = rows(resumed).join("\n");
    assertStringIncludes(rendered, "> why is the build red");
    assertStringIncludes(rendered, "because fmt failed");
    assert(!rendered.includes("the older turn"), "only the continued session");
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("continueLast starts a fresh session when nothing is persisted yet", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service, { continueLast: true });
    await session.start();
    assert(session.currentSessionID() !== "", "a session must still start");
    assertEquals(rows(session).length, 0, "a first run prints no history");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("resumeSession wins over continueLast and reprints in order", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const first = newSession(service);
    await first.start();
    const firstId = first.currentSessionID();
    service.seedTranscript(firstId, [
      { role: "user", text: "first turn" },
      { role: "assistant", text: "first reply" },
      { role: "user", text: "second turn" },
    ]);
    await first.close();

    // A newer session exists, but an explicit -r target must be honoured.
    const later = newSession(service);
    await later.start();
    await later.close();

    const resumed = newSession(service, {
      continueLast: true,
      resumeSession: firstId,
    });
    await resumed.start();

    assertEquals(resumed.currentSessionID(), firstId);
    const rendered = rows(resumed);
    assertEquals(
      rendered.filter((row) => row.startsWith("> ")).length,
      2,
      "both user turns reprint",
    );
    assertEquals(
      rendered.slice(0, 3),
      ["> first turn", "first reply", "> second turn"],
      "history reprints in its original order, assistant rows carrying raw " +
        "Markdown through the assistant projection",
    );
    assertEquals(
      resumed.controller.store.messageKinds.get(1),
      "assistant",
      "a reprinted assistant turn must render as Markdown, not raw source",
    );
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("an unresolvable resume target reports once and still starts a usable session", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service, { resumeSession: "missing-session" });
    await session.start();

    assert(session.currentSessionID() !== "", "a session must still start");
    assertStringIncludes(rows(session).join("\n"), "missing-session");
    // The failed resume is reported once; the fresh session stays usable.
    const accepted = await service.prompt({
      sessionId: session.currentSessionID(),
      text: "hello after failed resume",
    });
    assertEquals(accepted.status, "running");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("a transcript read failure keeps the resumed session usable", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const first = newSession(service);
    await first.start();
    const id = first.currentSessionID();
    service.seedTranscript(id, [{ role: "user", text: "remember me" }]);
    await first.close();

    // Stand in for a Core that can open the session but cannot project it.
    const original = service.getTranscript;
    service.getTranscript = () =>
      Promise.reject(new Error("transcript unavailable"));

    const resumed = newSession(service, { resumeSession: id });
    await resumed.start();

    assertEquals(
      resumed.currentSessionID(),
      id,
      "the session is still adopted",
    );
    assertStringIncludes(
      rows(resumed).join("\n"),
      "transcript unavailable",
      "the missing reprint is disclosed rather than silent",
    );
    service.getTranscript = original;
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("isDirectoryTarget separates a path from a session id", () => {
  // A bare token is an id: that is what `opensac -r abc123` means.
  assertEquals(isDirectoryTarget("abc123"), false);
  assertEquals(isDirectoryTarget(""), false);
  // Any separator makes it a path, on either platform's spelling.
  assertEquals(isDirectoryTarget("/var/tmp/project"), true);
  assertEquals(isDirectoryTarget("./"), true);
  assertEquals(isDirectoryTarget(".."), true);
  assertEquals(isDirectoryTarget("~/code/app"), true);
  assertEquals(isDirectoryTarget("C:\\Users\\me\\app"), true);
});

test("a resume target in another directory is not adopted", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    // The session belongs to a different project than the one we start in.
    const foreign = newSession(service, { workDir: "/other" });
    await foreign.start();
    const foreignId = foreign.currentSessionID();
    service.seedTranscript(foreignId, [{ role: "user", text: "elsewhere" }]);
    await foreign.close();

    const here = newSession(service, { resumeSession: foreignId });
    await here.start();

    assert(
      here.currentSessionID() !== foreignId,
      "a session of another directory must not be adopted under this cwd",
    );
    assertStringIncludes(rows(here).join("\n"), foreignId);
    await here.close();
  } finally {
    guard.restore();
  }
});

test("a Core failure during resume propagates instead of reporting a bad id", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    // Stand in for an unreachable Core: not a missing session.
    service.openSession = () =>
      Promise.reject(new Error("core connection lost"));
    const session = newSession(service, { resumeSession: "session-9" });
    await assertRejects(() => session.start(), Error, "core connection lost");
  } finally {
    guard.restore();
  }
});

test("-c with no session in the directory ignores other directories", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const elsewhere = newSession(service, { workDir: "/other" });
    await elsewhere.start();
    await elsewhere.close();

    // Nothing was ever recorded for /project, so `-c` starts fresh rather than
    // continuing an unrelated directory's conversation.
    const session = newSession(service, {
      continueLast: true,
    });
    await session.start();
    assertEquals(rows(session).length, 0, "no history reprinted");
    assert(session.currentSessionID() !== elsewhere.currentSessionID());
    await session.close();
  } finally {
    guard.restore();
  }
});

test("a resume scopes its open to the directory the target came from", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    // The shared Core's startup directory is not the front end's cwd, so an
    // unscoped open would resolve against a directory that holds no session.
    const first = newSession(service, { workDir: "/project" });
    await first.start();
    const id = first.currentSessionID();
    service.seedTranscript(id, [{ role: "user", text: "keep me" }]);
    await first.close();

    const calls: Array<{ sessionId: string; workDir?: string }> = [];
    const original = service.openSession;
    service.openSession = (input) => {
      calls.push({ ...input });
      return original(input);
    };

    const resumed = newSession(service, {
      continueLast: true,
      workDir: "/project",
    });
    await resumed.start();

    assertEquals(resumed.currentSessionID(), id, "-c still resumes");
    assert(
      calls.some((c) => c.workDir === "/project"),
      `the resume open must carry its work directory, got ${JSON.stringify(
        calls,
      )}`,
    );
    service.openSession = original;
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("a resumed session inherits its persisted mode", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const first = newSession(service, { mode: "plan" });
    await first.start();
    const id = first.currentSessionID();
    await first.close();

    // No explicit --mode: the persisted session mode must win, exactly as the
    // `/sessions` switch path applies it, or `-r` silently downgrades a plan
    // session to the product default on its first prompt.
    const resumed = newSession(service, { mode: "", resumeSession: id });
    await resumed.start();
    assertEquals(resumed.mode, "plan", "the persisted mode survives -r");
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("repeated resume reprints the history once, not twice", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const first = newSession(service);
    await first.start();
    const id = first.currentSessionID();
    service.seedTranscript(id, [{ role: "user", text: "only once" }]);
    await first.close();

    const resumed = newSession(service, { resumeSession: id });
    await resumed.start();
    // A second resume of the same session (switch away and back) replaces the
    // reprint rather than appending a duplicate copy of it.
    await resumed.resumePersistedSession(id);

    const rendered = rows(resumed);
    assertEquals(
      rendered.filter((row) => row === "> only once").length,
      1,
      `history must reprint once, got ${JSON.stringify(rendered)}`,
    );
    await resumed.close();
  } finally {
    guard.restore();
  }
});

test("a not-resident Core answer is retried, not reported as a bad id", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    // A real row, so the resumed session is a genuine persisted identity that
    // the standard teardown can close.
    const seeded = await service.createSession({ workDir: "/project" });
    const id = seeded.sessionId;
    // Stand in for a Core restart: the first open answers "persisted but not
    // resident", using the dedicated protocol code over a message that is
    // deliberately identical to a missing-session text.
    const original = service.openSession;
    let attempts = 0;
    service.openSession = (input) => {
      attempts++;
      if (attempts === 1) {
        return Promise.reject(sessionNotResidentError(input.sessionId));
      }
      return original(input);
    };
    const session = newSession(service, { resumeSession: id });
    await session.start();
    try {
      assertEquals(
        attempts,
        2,
        "a not-resident answer must re-open rather than conclude the id is bad",
      );
      assertEquals(session.currentSessionID(), id);
      assert(
        !rows(session).some(
          (row) =>
            row.includes("resume_failed") || row.includes("Cannot resume"),
        ),
        "a Core restart must not be reported as an unresumable session",
      );
    } finally {
      service.openSession = original;
    }
  } finally {
    guard.restore();
  }
});

test("continueLast skips an abandoned empty session", async () => {
  // Every startup persists its session row, so the newest row is often a
  // never-used empty one. `-c` must continue the newest conversation, not the
  // newest file, or it reprints nothing and looks like it never resumed.
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const conversation = newSession(service);
    await conversation.start();
    const conversationId = conversation.currentSessionID();
    service.seedTranscript(conversationId, [
      { role: "user", text: "the real question" },
      { role: "assistant", text: "the real answer" },
    ]);
    await conversation.close();

    // A later, abandoned startup leaves a newer but empty session.
    const abandoned = newSession(service);
    await abandoned.start();
    await abandoned.close();
    assert(
      abandoned.currentSessionID() !== conversationId,
      "the abandoned session is a distinct newer row",
    );

    const resumed = newSession(service, { continueLast: true });
    await resumed.start();
    try {
      assertEquals(
        resumed.currentSessionID(),
        conversationId,
        "-c continues the newest session that has a conversation",
      );
      const rendered = rows(resumed).join("\n");
      assertStringIncludes(rendered, "> the real question");
      assertStringIncludes(rendered, "the real answer");
    } finally {
      await resumed.close();
    }
  } finally {
    guard.restore();
  }
});

test("a resumed assistant turn reprints as an assistant row", async () => {
  // The reprint keeps the raw Markdown source on an assistant-kind row so the
  // history renders through the same Markdown projection as a live turn.
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const first = newSession(service);
    await first.start();
    const id = first.currentSessionID();
    service.seedTranscript(id, [
      { role: "user", text: "use **bold** and `code`" },
      { role: "assistant", text: "a **rendered** reply" },
    ]);
    await first.close();

    const resumed = newSession(service, { resumeSession: id });
    await resumed.start();
    try {
      const store = resumed.controller.store;
      const rowIndex = store.messages.findIndex(
        (row) => row === "a **rendered** reply",
      );
      assert(rowIndex >= 0, "the raw Markdown reprint is stored");
      assertEquals(
        store.messageKinds.get(rowIndex),
        "assistant",
        "the row renders through the assistant Markdown projection",
      );
    } finally {
      await resumed.close();
    }
  } finally {
    guard.restore();
  }
});

test("a /sessions switch reprints the durable conversation", async () => {
  // The switch command used to adopt the session and reset the transcript
  // without reprinting it, so the conversation the Runtime replayed into the
  // Agent stayed invisible.
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const target = newSession(service);
    await target.start();
    const targetId = target.currentSessionID();
    service.seedTranscript(targetId, [
      { role: "user", text: "earlier question" },
      { role: "assistant", text: "earlier **answer**" },
    ]);
    await target.close();

    const live = newSession(service);
    await live.start();
    const ownId = live.currentSessionID();
    const result = await live.switchSession(targetId);
    try {
      assertEquals(result.error, undefined, JSON.stringify(result));
      assertEquals(live.currentSessionID(), targetId);
      const rendered = rows(live).join("\n");
      assertStringIncludes(rendered, "> earlier question");
      assertStringIncludes(rendered, "earlier **answer**");
      assert(
        !rendered.includes(ownId),
        "only the switched-to session's conversation prints",
      );
      const rowIndex = live.controller.store.messages.findIndex(
        (row) => row === "earlier **answer**",
      );
      assertEquals(
        live.controller.store.messageKinds.get(rowIndex),
        "assistant",
      );
    } finally {
      await live.close();
    }
  } finally {
    guard.restore();
  }
});

test("/sessions protects the current session by resolved ID prefix", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service);
    await session.start();
    const currentId = session.currentSessionID();
    const prefix = currentId.slice(0, Math.max(1, currentId.length - 1));
    const switched = await session.switchSession(prefix);
    assertStringIncludes(
      switched.message ?? "",
      session.translator.text("sessions.already_current"),
    );
    const deleted = await session.deleteSession(prefix);
    assertStringIncludes(
      deleted.message ?? "",
      session.translator.text("sessions.cannot_delete_current"),
    );
    assertEquals(deleted.error, true);
    await session.close();
  } finally {
    guard.restore();
  }
});

test("setMode rolls back the local mode when Core rejects the change", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service);
    await session.start();
    const original = service.setSessionConfig.bind(service);
    service.setSessionConfig = (input) => {
      if (input.mode === "os") {
        return Promise.reject(
          new Error("OS mode only supports bash and cannot run an expert team"),
        );
      }
      return original(input);
    };
    session.setMode("os");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(session.mode, "yolo");
    assertStringIncludes(rows(session).join("\n"), "cannot run an expert team");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("setMode adopts the canonical config returned by Core", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service);
    await session.start();
    const original = service.setSessionConfig.bind(service);
    service.setSessionConfig = async (input) => {
      const view = await original(input);
      return { ...view, mode: "plan" };
    };
    session.setMode("agent");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(session.mode, "plan");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("a superseded config sync response cannot overwrite the latest mode", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const session = newSession(service);
    await session.start();
    const original = service.setSessionConfig.bind(service);
    let releaseFirst: (() => void) | undefined;
    service.setSessionConfig = async (input) => {
      const view = await original(input);
      const snapshot = { ...view, capabilities: { ...view.capabilities } };
      if (input.mode === "agent") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return snapshot;
    };
    session.setMode("agent");
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.setMode("os");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(session.mode, "os");
    releaseFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(session.mode, "os");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("switching sessions adopts canonical config without rewriting it", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const target = await service.createSession({
      workDir: "/project",
      providerName: "target-provider",
      modelID: "target-model",
      mode: "os",
      thinkingLevel: "high",
      capabilities: { multiAgent: true },
    });
    const syncs: unknown[] = [];
    const original = service.setSessionConfig.bind(service);
    service.setSessionConfig = (input) => {
      syncs.push(input);
      return original(input);
    };

    const session = newSession(service);
    await session.start();
    const ownId = session.currentSessionID();
    const switched = await session.switchSession(target.sessionId);
    assertEquals(switched.error, undefined, JSON.stringify(switched));
    assertEquals(session.currentSessionID(), target.sessionId);
    assertEquals(session.providerName, "target-provider");
    assertEquals(session.modelID, "target-model");
    assertEquals(session.mode, "os");
    assertEquals(session.thinkingLevel, "high");
    assertEquals(session.multiAgent, true);
    assertEquals(
      syncs.length,
      0,
      "adopting a session must not write the previous session's config back",
    );

    await session.switchSession(ownId);
    assertEquals(session.currentSessionID(), ownId);
    assertEquals(session.providerName, "test-provider");
    assertEquals(session.modelID, "test-model");
    assertEquals(session.mode, "yolo");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("a stale config sync cannot overwrite the newly adopted session", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const target = await service.createSession({
      workDir: "/project",
      providerName: "target-provider",
      modelID: "target-model",
      mode: "os",
    });
    const session = newSession(service);
    await session.start();
    const firstId = session.currentSessionID();
    const original = service.setSessionConfig.bind(service);
    let release: (() => void) | undefined;
    service.setSessionConfig = async (input) => {
      const view = await original(input);
      if (input.sessionId !== firstId) return view;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return view;
    };
    session.setMode("agent");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.resumePersistedSession(target.sessionId, "/project");
    assertEquals(session.currentSessionID(), target.sessionId);
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      session.currentSessionID(),
      target.sessionId,
      "the late response belongs to the session we left",
    );
    assertEquals(session.mode, "os");
    assertEquals(session.modelID, "target-model");
    await session.close();
  } finally {
    guard.restore();
  }
});

test("session switch resets session-scoped decisions and ignores foreign ones", async () => {
  const guard = isolateConfigDir();
  try {
    const service = createFakeTUIService();
    const target = await service.createSession({
      workDir: "/project",
      providerName: "target-provider",
      modelID: "target-model",
    });
    const session = newSession(service);
    await session.start();
    const firstId = session.currentSessionID();
    service.requestDecision({
      sessionId: firstId,
      runId: "run-1",
      requestId: "ap-first",
      kind: "approval",
      toolName: "write",
    });
    assertEquals(session.controller.shownApproval?.approvalID, "ap-first");
    await session.resumePersistedSession(target.sessionId, "/project");
    assertEquals(session.controller.shownApproval, undefined);
    assertEquals(session.controller.approvalQueue.length, 0);
    service.requestDecision({
      sessionId: "another-session",
      runId: "run-other",
      requestId: "ap-other",
      kind: "approval",
      toolName: "write",
    });
    assertEquals(session.controller.shownApproval, undefined);
    await session.close();
  } finally {
    guard.restore();
  }
});
