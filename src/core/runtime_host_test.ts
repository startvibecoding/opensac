import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import { encodeBase64 } from "../compat/encoding.ts";
import { join } from "../compat/path.ts";
import {
  defaultSettings,
  getSessionDir,
  loadGlobalSettingsSparse,
  type Settings,
} from "../config/settings.ts";
import { CoreSessionNotResidentError } from "./runtime_protocol.ts";
import { openOrCreateSession } from "../agentruntime/session_lifecycle.ts";
import {
  RuntimeLeaseBusyError,
  SessionRecoveryRequiredError,
} from "../session/mod.ts";
import { createSQLiteCronStore } from "../cron/sqlite_store.ts";
import { knowledgeBaseCronJobID } from "../agentruntime/knowledge_cron.ts";
import {
  createKnowledgeBaseService,
  defaultKnowledgeBaseIndexPolicy,
} from "../agentruntime/knowledgebase.ts";
import {
  claimDeliveryOperation,
  closeDatabases,
  createDeliveryPlan,
  createProject,
  currentRuntimeLeaseBinding,
  type DeliveryOperation,
  type DeliveryPlan,
  getDeliveryOperation,
  getExecutionIntent,
  openByIDExact,
  updateDeliveryOperation,
  validateRuntimeLease,
} from "../session/mod.ts";
import {
  type DurableRun,
  RunStore,
  SessionRunEventSink,
} from "../agentruntime/mod.ts";
import { getDurableRun } from "../agentruntime/run_queries.ts";
import { create as createFactoryProvider } from "../provider/factory/factory.ts";
import { MockProvider } from "../provider/mock.ts";
import {
  type ChatParams,
  type Model,
  streamDone,
  streamError,
  streamStart,
  type StreamEvent,
  streamTextDelta,
  streamToolCall,
} from "../provider/types.ts";
import { approvalReviewToolName } from "../agentruntime/approval_review.ts";
import { checkpointToolName } from "../agent/compaction_checkpoint.ts";
import { coreEventToAgentEvent } from "../tui/run_event_projection.ts";
import { EVENT_TEXT_DELTA } from "../agent/events.ts";
import { SOURCE_ACP, SOURCE_TUI } from "../agentruntime/source.ts";
import type { Service as SkillHubService } from "../skillhub/mod.ts";
import { AttachmentService } from "../agentruntime/input.ts";
import { defaultAttachmentPolicy } from "../agentruntime/attachment.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreExtensionHandler,
  createProductionCoreRuntimeDependencies,
} from "./runtime_host.ts";
import {
  type CoreExtensionHandler,
  type CorePendingDecisionView,
  type CoreRuntimeEvent,
  type CoreRuntimeHostOptions,
  type CoreSessionRuntime,
} from "./runtime.ts";
import {
  testWithIsolatedConfig as test,
  withIsolatedConfig,
} from "../test_helpers.ts";
import { trustPlugin } from "../agentruntime/plugin/trust.ts";

class FakeSessionRuntime implements CoreSessionRuntime {
  readonly sessionId: string;
  readonly events: string[] = [];
  cancelled: string[] = [];
  closed = false;
  readonly sources: string[] = [];

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  rebindSource(source: string): void {
    this.sources.push(source);
  }

  async prompt(input: { text: string }): Promise<{ runId: string }> {
    this.events.push(`prompt:${input.text}`);
    return { runId: `${this.sessionId}-run` };
  }

  async cancelRun(runId: string): Promise<void> {
    this.cancelled.push(runId);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  pendingDecisions(): CorePendingDecisionView[] {
    return [];
  }

  async resolveApproval(): Promise<void> {}

  async resolveQuestion(): Promise<void> {}
}

class StreamingSessionRuntime implements CoreSessionRuntime {
  readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  async prompt(input: { text: string }): Promise<{
    runId: string;
    events: AsyncIterable<CoreRuntimeEvent>;
  }> {
    const runId = `${this.sessionId}-stream`;
    const sessionId = this.sessionId;
    return {
      runId,
      events: (async function* () {
        yield {
          sessionId,
          runId,
          sequence: 99,
          eventType: "text_delta",
          payload: { text: input.text },
          terminal: false,
        };
        yield {
          sessionId,
          runId,
          sequence: 100,
          eventType: "run_finished",
          payload: { status: "completed" },
          terminal: true,
        };
      })(),
    };
  }

  async cancelRun(_runId: string): Promise<void> {}

  async close(): Promise<void> {}

  pendingDecisions(): CorePendingDecisionView[] {
    return [];
  }

  async resolveApproval(): Promise<void> {}

  async resolveQuestion(): Promise<void> {}
}

function seedFailedDelivery(
  sessionDir: string,
  failureCode: string,
): {
  sessionId: string;
  operationId: string;
} {
  const sessionId = "core-delivery-session";
  const operationId = "core-delivery-op";
  const started = new Date();
  const run: DurableRun = {
    id: "core-delivery-run",
    sessionId,
    intentId: "core-delivery-intent",
    retryOf: "",
    attempt: 1,
    workDir: "",
    source: "test",
    model: "test",
    mode: "yolo",
    status: "completed",
    startedAt: started,
    finishedAt: started,
    error: "",
    errorInfo: {},
    progress: {},
    usage: null,
    contextUsage: null,
    inputResourceIds: [],
    submissionKeyHash: "",
    submissionScope: "",
    submissionFingerprint: "",
    userEntryId: "",
    assistantEntryId: "",
    conversationTurnId: "core-delivery-turn",
    conversationTurn: true,
  };
  new RunStore(sessionDir).create(run);
  new SessionRunEventSink(sessionDir).recordJSON(
    sessionId,
    run.id,
    "started",
    run.source,
    run.status,
    run.model,
    run.mode,
    { intentId: run.intentId, attempt: run.attempt },
  );
  const operation: DeliveryOperation = {
    id: operationId,
    intentId: "core-delivery-intent",
    operationKey: "caption",
    artifactId: "",
    operationKind: "send_text",
    sequence: 1,
    dependsOn: "",
    idempotencyKey: operationId,
    payloadDigest: "sha256:core",
    status: "pending",
    providerAssetId: "",
    providerMessageId: "",
    providerState: undefined,
    attemptCount: 0,
    nextAttemptAt: null,
    failureCode: "",
    retryWindowStartedAt: null,
    leaseOwner: "",
    leaseEpoch: 0,
    createdAt: started,
    updatedAt: started,
  };
  const plan: DeliveryPlan = {
    intent: {
      id: operation.intentId,
      sessionId,
      runId: run.id,
      platform: "wechat",
      targetId: "chat",
      replyMessageId: "",
      transportContext: { caption: "hello" },
      status: "pending",
      createdAt: started,
      updatedAt: started,
    },
    operations: [operation],
  };
  createDeliveryPlan(sessionDir, plan);
  const claimed = claimDeliveryOperation(
    sessionDir,
    operationId,
    "core-test-worker",
    new Date(),
    60_000,
  );
  updateDeliveryOperation(
    sessionDir,
    operationId,
    "core-test-worker",
    claimed.leaseEpoch,
    "failed",
    "",
    "",
    undefined,
    failureCode,
    null,
  );
  return { sessionId, operationId };
}

test("production Core dependencies create and close a persisted session", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-production-",
  });
  try {
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(defaultSettings()),
    });
    const session = await host.createSession({ workDir });
    assertEquals(session.workDir, workDir);
    await host.closeSession({ sessionId: session.sessionId });
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("a restarted Core reports a persisted session as not resident and re-opens it", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-restart-",
  });
  try {
    const settings = defaultSettings();
    const options = {
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(settings),
    };
    const before = await createCoreRuntimeHost(options);
    const session = await before.createSession({ workDir });
    await before.close();

    // A new Core process shares the session database but not the previous
    // process's in-memory session map.
    const after = await createCoreRuntimeHost(options);
    try {
      assertEquals(
        (await after.listSessions()).length,
        0,
        "a restarted Core has no resident session",
      );
      await assertRejects(
        () => after.history({ sessionId: session.sessionId }),
        CoreSessionNotResidentError,
      );
      // The persisted identity is intact and re-opening restores it.
      assert(
        (await after.listPersistedSessions({ workDir })).some(
          (entry) => entry.sessionId === session.sessionId,
        ),
        "the persisted session survives the restart",
      );
      const reopened = await after.openSession({
        sessionId: session.sessionId,
      });
      assertEquals(reopened.sessionId, session.sessionId);
      assertEquals(
        (await after.history({ sessionId: session.sessionId })).length,
        0,
      );
    } finally {
      await after.close();
    }
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
    closeDatabases();
  }
});

test("a restarted Core converges a Run left running by the previous process", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-orphan-",
  });
  try {
    const settings = defaultSettings();
    const sessionDir = getSessionDir(settings);
    const options = {
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(settings),
    };
    const before = await createCoreRuntimeHost(options);
    const session = await before.createSession({ workDir });
    const started = new Date();
    // A durable Run whose owning process is gone: the Core died mid-run.
    new RunStore(sessionDir).create({
      id: "orphan-run",
      sessionId: session.sessionId,
      intentId: "orphan-intent",
      retryOf: "",
      attempt: 1,
      workDir,
      source: "acp",
      model: "",
      mode: "yolo",
      status: "running",
      startedAt: started,
      finishedAt: new Date(0),
      error: "",
      errorInfo: {},
      progress: {},
      usage: null,
      contextUsage: null,
      inputResourceIds: [],
      submissionKeyHash: "",
      submissionScope: "",
      submissionFingerprint: "",
      userEntryId: "",
      assistantEntryId: "",
      conversationTurnId: "",
      conversationTurn: false,
    } satisfies DurableRun);
    await before.close();

    const after = await createCoreRuntimeHost(options);
    try {
      await after.openSession({ sessionId: session.sessionId });
      // Admission reconciles the orphan through the shared recovery path
      // rather than surfacing a bare recovery-required error. A prompt that
      // never reaches its provider is enough: the point is that admission no
      // longer rejects the session.
      let failure: unknown;
      try {
        await after.prompt({ sessionId: session.sessionId, text: "hi" });
      } catch (error) {
        failure = error;
      }
      assert(
        !(failure instanceof SessionRecoveryRequiredError),
        `admission must recover the orphan, got ${
          failure instanceof Error ? failure.name : String(failure)
        }`,
      );
    } finally {
      await after.close();
    }
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
    closeDatabases();
  }
});

test("Core-owned session identity is minted, listed, and reopens with its persisted mode", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-identity-",
  });
  try {
    const settings = defaultSettings();
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(settings),
    });
    const session = await host.createSession({ workDir });
    assert(session.sessionId !== "", "the Core mints the persisted identity");
    // The identity is persisted eagerly: it appears in the persisted listing
    // before any prompt ran and survives close/reopen (TUI session switching).
    const listed = await host.listPersistedSessions({ workDir });
    assert(
      listed.some((entry) => entry.sessionId === session.sessionId),
      `expected ${session.sessionId} in ${JSON.stringify(listed)}`,
    );
    // Persisted session facts (work directory and mode) reach the view on
    // open instead of being resolved by a front-end.
    const manager = openByIDExact(getSessionDir(settings), session.sessionId);
    manager.appendModeChange("plan");
    await host.closeSession({ sessionId: session.sessionId });
    const reopened = await host.openSession({
      sessionId: session.sessionId,
      source: SOURCE_TUI,
    });
    assertEquals(reopened.sessionId, session.sessionId);
    assertEquals(reopened.workDir, workDir);
    assertEquals(reopened.mode, "plan");
    assertEquals(
      reopened.source,
      SOURCE_TUI,
      "an explicit open source replaces the Core host fallback",
    );
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
    closeDatabases();
  }
});

test("production Core dependencies execute a prompt with a provider", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-prompt-",
  });
  const model: Model = {
    id: "mock-model",
    name: "Mock Model",
    provider: "mock",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  };
  const provider = new MockProvider(
    "mock",
    [model],
    [
      { type: streamTextDelta, textDelta: "hello" },
      { type: streamDone, stopReason: "end_turn" },
    ],
  );
  try {
    const settings = defaultSettings();
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "mock",
      modelID: model.id,
      dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
        provider,
        model,
      })),
    });
    const session = await host.createSession({ workDir });
    const accepted = await host.prompt({
      sessionId: session.sessionId,
      text: "hi",
    });
    const events = host.subscribeRunEvents(session.sessionId, accepted.runId);
    const collected: CoreRuntimeEvent[] = [];
    for await (const event of events) collected.push(event);
    assertEquals(collected[0].eventType, "run_started");
    assertEquals(
      collected.some((event) => event.eventType === "text_delta"),
      true,
    );
    assertEquals(collected.at(-1)?.eventType, "run_finished");
    assertEquals(
      collected.find((event) => event.eventType === "text_delta")?.payload.text,
      "hello",
    );
    // The terminal assistant message is durable: the Runtime-owned turn end
    // stages it through the shared execution observation, so a resumed front
    // end reprints the reply instead of only the user turns.
    assertEquals(await host.transcript({ sessionId: session.sessionId }), [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
    ]);
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host consumes SessionRuntime event streams", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-stream-",
  });
  try {
    const observed: CoreRuntimeEvent[] = [];
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "test-provider",
      modelID: "test-model",
      eventSink: (event) => observed.push(event),
      dependencies: {
        createSessionRuntime: (input) =>
          new StreamingSessionRuntime(input.sessionId),
      },
    });
    const session = await host.createSession({ workDir });
    const accepted = await host.prompt({
      sessionId: session.sessionId,
      text: "hi",
    });
    const events = host.subscribeRunEvents(session.sessionId, accepted.runId);
    const collected: CoreRuntimeEvent[] = [];
    for await (const event of events) collected.push(event);
    assertEquals(
      collected.map((event) => [event.eventType, event.sequence]),
      [
        ["run_started", 1],
        ["text_delta", 2],
        ["run_finished", 3],
      ],
    );
    assertEquals(
      observed.map((event) => event.eventType),
      ["run_started", "text_delta", "run_finished"],
    );
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core extension handler owns project, attachment, doctor, and env surfaces", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-extension-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    settings.defaultProvider = "alpha";
    settings.defaultModel = "alpha-model";
    settings.providers = {
      alpha: {
        api: "openai-chat",
        baseUrl: "https://alpha.example/v1",
        apiKey: "secret-alpha-key",
        models: [{ id: "alpha-model", name: "Alpha" }],
      },
    };
    const handler = createProductionCoreExtensionHandler(settings);
    const project = await handler(
      "project.create",
      { name: "Alpha" },
      new AbortController().signal,
    );
    const projects = await handler(
      "project.list",
      {},
      new AbortController().signal,
    );
    const attachments = await handler(
      "attachment.list",
      { sessionId: "missing-session" },
      new AbortController().signal,
    );
    const env = await handler(
      "manage.env.get",
      {},
      new AbortController().signal,
    );
    const settingsView = await handler(
      "manage.settings.get",
      {},
      new AbortController().signal,
    );
    assertEquals(
      (settingsView as { defaultProvider: string }).defaultProvider,
      "alpha",
    );
    assertEquals(
      JSON.stringify(settingsView).includes("secret-alpha-key"),
      false,
    );
    const providers = await handler(
      "manage.providers.list",
      {},
      new AbortController().signal,
    );
    assertEquals(
      (providers as { providers: { name: string; maskedKey: string }[] })
        .providers[0].name,
      "alpha",
    );
    assertEquals(JSON.stringify(providers).includes("secret-alpha-key"), false);
    const doctor = await handler(
      "doctor",
      { cwd: workDir },
      new AbortController().signal,
    );
    const attachmentService = new AttachmentService(
      settings.sessionDir,
      defaultAttachmentPolicy(),
    );
    const attachment = await attachmentService.acceptArtifact(
      "session-1",
      "run-1",
      {
        origin: "test",
        reference: "test://note.txt",
        kind: "file",
        filename: "note.txt",
        mediaType: "text/plain",
        sizeHint: 5,
        open: () => ({ bytes: new TextEncoder().encode("hello") }),
      },
    );
    const fetched = await handler(
      "attachment.fetch",
      { sessionId: "session-1", attachmentId: attachment.id },
      new AbortController().signal,
    );
    const stored = await handler(
      "attachment.store",
      {
        sessionId: "session-2",
        runId: "run-2",
        filename: "stored.txt",
        mediaType: "text/plain",
        contentBase64: encodeBase64(new TextEncoder().encode("stored")),
      },
      new AbortController().signal,
    );
    const storedId = (stored as { attachmentId: string }).attachmentId;

    assertEquals((project as { name: string }).name, "Alpha");
    const listed = (
      projects as {
        projects: { id: string; name: string; sessionCount: number }[];
      }
    ).projects;
    assertEquals(listed[0].id, (project as { id: string }).id);
    assertEquals(listed[0].name, "Alpha");
    assertEquals(listed[0].sessionCount, 0);
    assertEquals(attachments, { attachments: [] });
    assertEquals(
      Array.isArray((env as { variables: unknown[] }).variables),
      true,
    );
    assertEquals((doctor as { checks: unknown[] }).checks.length > 0, true);
    assertEquals(fetched, {
      filename: "note.txt",
      mediaType: "text/plain",
      size: 5,
      contentBase64: encodeBase64(new TextEncoder().encode("hello")),
    });
    assertEquals((stored as { filename: string }).filename, "stored.txt");
    const storedFetched = await handler(
      "attachment.fetch",
      { sessionId: "session-2", attachmentId: storedId },
      new AbortController().signal,
    );
    assertEquals(
      (storedFetched as { contentBase64: string }).contentBase64,
      encodeBase64(new TextEncoder().encode("stored")),
    );

    const expert = await handler(
      "manage.experts.create",
      {
        scope: "project",
        cwd: workDir,
        bundle: {
          manifest: {
            schemaVersion: 1,
            name: "core-expert",
            expertType: "agent",
            agentName: "lead",
            displayName: { zh: "核心专家", en: "Core Expert" },
          },
          agents: { lead: "---\nname: lead\n---\nCore expert.\n" },
        },
      },
      new AbortController().signal,
    );
    assertEquals((expert as { scope: string }).scope, "project");
    const expertList = await handler(
      "manage.experts.list",
      { scope: "project", cwd: workDir },
      new AbortController().signal,
    );
    assertEquals(
      (expertList as { experts: { name: string }[] }).experts.some(
        (item) => item.name === "core-expert",
      ),
      true,
    );
    const expertBundle = (expert as { bundle: { manifest: { name: string } } })
      .bundle;
    const fetchedExpert = await handler(
      "manage.experts.get",
      { scope: "project", cwd: workDir, name: "core-expert" },
      new AbortController().signal,
    );
    assertEquals(
      (fetchedExpert as { bundle: { manifest: { name: string } } }).bundle
        .manifest.name,
      expertBundle.manifest.name,
    );
    await handler(
      "manage.experts.delete",
      { scope: "project", cwd: workDir, name: "core-expert" },
      new AbortController().signal,
    );
    const afterDelete = await handler(
      "manage.experts.list",
      { scope: "project", cwd: workDir },
      new AbortController().signal,
    );
    assertEquals(
      (afterDelete as { experts: { name: string }[] }).experts.some(
        (item) => item.name === "core-expert",
      ),
      false,
    );
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core settings patch persists allowed defaults", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-settings-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.settings.patch",
      { patch: { defaultMode: "plan", defaultModel: "patched-model" } },
      new AbortController().signal,
    );
    assertEquals((result as { defaultMode: string }).defaultMode, "plan");
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.defaultMode, "plan");
    assertEquals(raw.defaultModel, "patched-model");
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core settings patch rejects creating a new strict sandbox", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-settings-strict-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    await assertRejects(
      () =>
        handler(
          "manage.settings.patch",
          { patch: { sandboxLevel: "strict" } },
          new AbortController().signal,
        ),
      /legacy read-only/,
    );
    await assertRejects(
      () =>
        handler(
          "manage.application.patch",
          { patch: { sandbox: { level: "strict" } } },
          new AbortController().signal,
        ),
      /legacy read-only/,
    );
    settings.sandbox = { enabled: true, level: "strict", allowNetwork: false };
    const preserved = await handler(
      "manage.settings.patch",
      { patch: { sandboxLevel: "strict" } },
      new AbortController().signal,
    );
    assertEquals(
      (preserved as { sandboxLevel: string }).sandboxLevel,
      "strict",
    );
    const appPreserved = await handler(
      "manage.application.patch",
      { patch: { sandbox: { level: "strict" } } },
      new AbortController().signal,
    );
    assertEquals(
      (appPreserved as { sandbox: { level: string } }).sandbox.level,
      "strict",
    );
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core settings view reports the legacy manual AI review default", async () => {
  const settings = defaultSettings();
  settings.approval = {};
  const handler = createProductionCoreExtensionHandler(settings);
  const view = await handler(
    "manage.settings.get",
    {},
    new AbortController().signal,
  );
  assertEquals((view as { aiAutoReview: boolean }).aiAutoReview, false);
  settings.approval = { aiAutoReview: true };
  const enabled = await handler(
    "manage.settings.get",
    {},
    new AbortController().signal,
  );
  assertEquals((enabled as { aiAutoReview: boolean }).aiAutoReview, true);
});

test("production Core stats summary returns an empty aggregate without stats DB", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-stats-summary-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.stats.summary",
      { from: "2026-01-01T00:00:00.000Z" },
      new AbortController().signal,
    );
    assertEquals(result, {
      sessions: 0,
      runs: 0,
      tokens: { input: 0, output: 0, total: 0 },
      cost: 0,
      since: "2026-01-01T00:00:00.000Z",
    });
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core stats timeseries returns an empty series without stats DB", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-stats-series-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.stats.timeseries",
      { from: "2026-01-01T00:00:00.000Z", group: "day" },
      new AbortController().signal,
    );
    assertEquals(result, {
      group: "day",
      points: [],
      from: "2026-01-01T00:00:00.000Z",
    });
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core memory get and put round trip", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-memory-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const projectDir = join(workDir, "project");
    await nodeRuntime.mkdir(projectDir, { recursive: true });
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const memoryPath = join(workDir, "memory.md");

    assertEquals(
      await handler(
        "manage.memory.get",
        { cwd: projectDir },
        new AbortController().signal,
      ),
      {
        content: "",
        path: memoryPath,
        source: "explicit",
        size: 0,
        updatedAt: "",
      },
    );
    assertEquals(
      await handler(
        "manage.memory.put",
        { cwd: projectDir, content: "# Memory\n\nhello" },
        new AbortController().signal,
      ),
      {
        size: 15,
        updatedAt:
          (await nodeRuntime.stat(memoryPath)).mtime?.toISOString() ?? "",
        path: memoryPath,
        source: "explicit",
      },
    );
    const read = (await handler(
      "manage.memory.get",
      { cwd: projectDir },
      new AbortController().signal,
    )) as {
      content: string;
      path: string;
      source: string;
      size: number;
      updatedAt: string;
    };
    assertEquals(read, {
      content: "# Memory\n\nhello",
      path: memoryPath,
      source: "explicit",
      size: 15,
      updatedAt:
        (await nodeRuntime.stat(memoryPath)).mtime?.toISOString() ?? "",
    });
    await assertRejects(
      () =>
        handler(
          "manage.memory.put",
          { cwd: projectDir, content: "x".repeat((1 << 20) + 1) },
          new AbortController().signal,
        ),
      Error,
      "memory content exceeds the 1048576 byte limit",
    );
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core knowledge bases create/list/get/update/delete", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-knowledge-",
  });
  try {
    const rootDir = join(workDir, "docs");
    await nodeRuntime.mkdir(rootDir, { recursive: true });
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const created = (await handler(
      "manage.knowledge-bases.create",
      {
        knowledgeBase: {
          name: "Docs",
          rootDir,
          preprocessProfile: "documents",
          provider: "",
          model: "",
          mode: "",
          thinkingLevel: "",
          schedule: "daily",
          enabled: true,
        },
      },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string; name: string }; status: string };
    const id = created.knowledgeBase.id;
    assertEquals(created.knowledgeBase.name, "Docs");
    assertEquals(created.status, "unindexed");
    const cronStore = createSQLiteCronStore(settings.sessionDir);
    assertEquals(cronStore.get(knowledgeBaseCronJobID(id)).schedule, "@daily");

    const listed = (await handler(
      "manage.knowledge-bases.list",
      {},
      new AbortController().signal,
    )) as { knowledgeBases: { knowledgeBase: { id: string } }[] };
    assertEquals(
      listed.knowledgeBases.map((item) => item.knowledgeBase.id),
      [id],
    );

    const updated = (await handler(
      "manage.knowledge-bases.update",
      {
        id,
        knowledgeBase: {
          name: "Reference",
          rootDir,
          preprocessProfile: "documents",
          provider: "",
          model: "",
          mode: "",
          thinkingLevel: "",
          schedule: "manual",
          enabled: true,
        },
      },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string; name: string } };
    assertEquals(updated.knowledgeBase.id, id);
    assertEquals(updated.knowledgeBase.name, "Reference");
    await assertRejects(async () => cronStore.get(knowledgeBaseCronJobID(id)));

    assertEquals(
      await handler(
        "manage.knowledge-bases.delete",
        { id },
        new AbortController().signal,
      ),
      { id, deleted: true },
    );
    assertEquals(
      (await handler(
        "manage.knowledge-bases.list",
        {},
        new AbortController().signal,
      )) as { knowledgeBases: unknown[] },
      { knowledgeBases: [] },
    );
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core knowledge scan starts a cached background index", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-knowledge-scan-",
  });
  try {
    const rootDir = join(workDir, "docs");
    await nodeRuntime.mkdir(rootDir, { recursive: true });
    await nodeRuntime.writeTextFile(join(rootDir, "readme.md"), "# Readme\n");
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    let service: ReturnType<typeof createKnowledgeBaseService> | undefined;
    const handler = createProductionCoreExtensionHandler(settings, {
      knowledgeServiceFactory: (currentSettings) =>
        (service ??= createKnowledgeBaseService(
          currentSettings.sessionDir ?? "",
          defaultKnowledgeBaseIndexPolicy(),
          currentSettings,
        )),
    });
    const created = (await handler(
      "manage.knowledge-bases.create",
      {
        knowledgeBase: {
          name: "Docs",
          rootDir,
          preprocessProfile: "documents",
          provider: "",
          model: "",
          mode: "",
          thinkingLevel: "",
          schedule: "manual",
          enabled: true,
        },
      },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string } };
    const id = created.knowledgeBase.id;
    const scan = (await handler(
      "manage.knowledge-bases.scan",
      { id },
      new AbortController().signal,
    )) as { started: boolean; alreadyRunning: boolean; status: string };
    assertEquals(scan.started, true);
    assertEquals(scan.alreadyRunning, false);
    assertEquals(scan.status, "indexing");
    const status = (await handler(
      "manage.knowledge-bases.status",
      { id },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string } };
    assertEquals(status.knowledgeBase.id, id);
    await service?.indexJob(id)?.done();
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core knowledge query requires an indexed base", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-knowledge-query-",
  });
  try {
    const rootDir = join(workDir, "docs");
    await nodeRuntime.mkdir(rootDir, { recursive: true });
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const created = (await handler(
      "manage.knowledge-bases.create",
      {
        knowledgeBase: {
          name: "Docs",
          rootDir,
          preprocessProfile: "documents",
          provider: "",
          model: "",
          mode: "",
          thinkingLevel: "",
          schedule: "manual",
          enabled: true,
        },
      },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string } };
    await assertRejects(
      () =>
        handler(
          "manage.knowledge-bases.query",
          { id: created.knowledgeBase.id, query: "readme" },
          new AbortController().signal,
        ),
      Error,
      "knowledge base has no completed index",
    );
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core knowledge MCP apply writes the canonical server", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-knowledge-mcp-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const rootDir = join(workDir, "docs");
    await nodeRuntime.mkdir(rootDir, { recursive: true });
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const created = (await handler(
      "manage.knowledge-bases.create",
      {
        knowledgeBase: {
          name: "Docs",
          rootDir,
          preprocessProfile: "documents",
          provider: "",
          model: "",
          mode: "",
          thinkingLevel: "",
          schedule: "manual",
          enabled: true,
        },
      },
      new AbortController().signal,
    )) as { knowledgeBase: { id: string } };
    const id = created.knowledgeBase.id;
    assertEquals(
      await handler(
        "manage.knowledge-bases.mcp.apply",
        { id, enabled: true },
        new AbortController().signal,
      ),
      { id, name: `knowledge-${id}`, enabled: true },
    );
    const config = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "mcp.json")),
    );
    assertEquals(config.mcpServers[0].name, `knowledge-${id}`);
    assertEquals(config.mcpServers[0].enabled, true);
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core SkillHub settings stay secret-safe across patch", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-skillhub-settings-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.skillHub = {
      defaultMarket: "custom.market",
      defaultInstallScope: "global",
      officialHandles: ["alice"],
      markets: [
        {
          id: "custom.market",
          name: "Custom Market",
          siteURL: "https://example.test",
          apiURL: "https://api.example.test",
          enabled: true,
          apiToken: "skillhub-secret",
          customField: "preserve-me",
        },
      ] as never,
    };
    await nodeRuntime.writeTextFile(
      join(workDir, "settings.json"),
      JSON.stringify(settings),
    );
    const handler = createProductionCoreExtensionHandler(settings);
    const view = (await handler(
      "manage.skillhub.get",
      {},
      new AbortController().signal,
    )) as { markets: Record<string, unknown>[] };
    assertEquals(view.markets[0].apiTokenConfigured, true);
    assertEquals("apiToken" in view.markets[0], false);

    const patched = (await handler(
      "manage.skillhub.patch",
      {
        patch: {
          defaultInstallScope: "project",
          markets: [{ id: "custom.market", name: "Renamed Market" }],
        },
      },
      new AbortController().signal,
    )) as { markets: Record<string, unknown>[] };
    assertEquals(patched.markets[0].apiTokenConfigured, true);
    assertEquals("apiToken" in patched.markets[0], false);
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.skillHub.defaultInstallScope, "project");
    assertEquals(raw.skillHub.markets[0].name, "Renamed Market");
    assertEquals(raw.skillHub.markets[0].apiToken, "skillhub-secret");
    assertEquals(raw.skillHub.markets[0].customField, "preserve-me");
    const refreshed = (await handler(
      "manage.skillhub.get",
      {},
      new AbortController().signal,
    )) as { markets: Record<string, unknown>[] };
    assertEquals(refreshed.markets[0].name, "Renamed Market");
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core SkillHub markets project the Core catalog", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-skillhub-catalog-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = (await handler(
      "manage.skillhub.markets",
      { sessionId: "session-1" },
      new AbortController().signal,
    )) as { defaultMarket: string; markets: { id: string }[] };
    assertEquals(result.defaultMarket, "skillhub.cn");
    assertEquals(
      result.markets.map((market) => market.id),
      ["clawhub.ai", "skillhub.cn"],
    );
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core SkillHub mutations delegate to the Core service", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-skillhub-mutation-",
  });
  const calls: string[] = [];
  const service = {
    install: (
      _signal: AbortSignal,
      request: { id: string; targetDir: string },
    ) => {
      calls.push(`install:${request.id}:${request.targetDir}`);
      return Promise.resolve({ name: request.id } as never);
    },
    uninstall: (market: string, id: string, scope: string) => {
      calls.push(`uninstall:${market}:${id}:${scope}`);
    },
  } as unknown as SkillHubService;
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings, {
      skillHubServiceFactory: () => service,
      setSessionSkill: async (sessionId, name, active) => {
        calls.push(`skill:${sessionId}:${name}:${active}`);
        return { sessionId, workDir, activeSkills: active ? [name] : [] };
      },
    });
    const installed = (await handler(
      "manage.skillhub.install",
      {
        id: "demo",
        sessionId: "session-1",
        targetDir: join(workDir, "skills"),
        scope: "project",
        activate: true,
      },
      new AbortController().signal,
    )) as { install: { name: string }; activated: boolean };
    assertEquals(installed.install.name, "demo");
    assertEquals(installed.activated, true);
    const uninstalled = await handler(
      "manage.skillhub.uninstall",
      {
        market: "skillhub.cn",
        id: "demo",
        sessionId: "session-1",
        scope: "project",
      },
      new AbortController().signal,
    );
    assertEquals(uninstalled, { uninstalled: true });
    assertEquals(calls, [
      `install:demo:${join(workDir, "skills")}`,
      "skill:session-1:demo:true",
      "uninstall:skillhub.cn:demo:project",
    ]);
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core cron run delegates execution to the Core runner", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-cron-run-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    let triggered = "";
    const handler = createProductionCoreExtensionHandler(settings, {
      runCronJob: async (job: { id?: string }) => {
        triggered = job.id ?? "";
        return "done";
      },
    } as never);
    const created = (await handler(
      "manage.cron.create",
      { name: "Run me", prompt: "Do work", schedule: "@daily", mode: "yolo" },
      new AbortController().signal,
    )) as { job: { id: string } };
    assertEquals(
      await handler(
        "manage.cron.run",
        { id: created.job.id },
        new AbortController().signal,
      ),
      { ok: true, jobId: created.job.id, triggered: true },
    );
    assertEquals(triggered, created.job.id);
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core cron list/create/update/remove persists jobs", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-cron-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const list = (await handler(
      "manage.cron.list",
      {},
      new AbortController().signal,
    )) as {
      enabled: boolean;
      running: boolean;
      jobs: Record<string, unknown>[];
    };
    assertEquals(list, { enabled: true, running: false, jobs: [] });

    const created = (await handler(
      "manage.cron.create",
      {
        name: "Daily report",
        prompt: "Summarize the project",
        schedule: "@daily",
        mode: "yolo",
        enabled: true,
      },
      new AbortController().signal,
    )) as { job: Record<string, unknown> };
    const jobID = created.job.id as string;
    assertEquals(created.job.name, "Daily report");
    assertEquals(created.job.schedule, "@daily");
    assertEquals(created.job.mode, "yolo");
    assertEquals(created.job.enabled, true);

    const updated = (await handler(
      "manage.cron.update",
      { id: jobID, prompt: "Summarize yesterday" },
      new AbortController().signal,
    )) as { job: Record<string, unknown> };
    assertEquals(updated.job.id, jobID);
    assertEquals(updated.job.prompt, "Summarize yesterday");

    assertEquals(
      await handler(
        "manage.cron.remove",
        { id: jobID },
        new AbortController().signal,
      ),
      { id: jobID, deleted: true },
    );
    const listed = (await handler(
      "manage.cron.list",
      {},
      new AbortController().signal,
    )) as {
      enabled: boolean;
      running: boolean;
      jobs: Record<string, unknown>[];
    };
    assertEquals(listed, { enabled: true, running: false, jobs: [] });
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core deliveries list and retry failed operations", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-deliveries-",
  });
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const seeded = seedFailedDelivery(
      settings.sessionDir,
      "delivery_retries_exhausted",
    );
    const handler = createProductionCoreExtensionHandler(settings);
    const listed = (await handler(
      "manage.deliveries.list",
      { sessionId: seeded.sessionId },
      new AbortController().signal,
    )) as { deliveries: Record<string, unknown>[]; count: number };
    assertEquals(listed.count, 1);
    assertEquals(listed.deliveries[0].operationId, seeded.operationId);
    assertEquals(listed.deliveries[0].retryable, true);
    assertEquals("payload" in listed.deliveries[0], false);
    assertEquals(
      await handler(
        "manage.deliveries.retry",
        { operationId: seeded.operationId },
        new AbortController().signal,
      ),
      { operationId: seeded.operationId, retried: true },
    );
    assertEquals(
      getDeliveryOperation(settings.sessionDir, seeded.operationId)!.status,
      "retry_wait",
    );
  } finally {
    closeDatabases();
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core MCP set replaces servers without leaking secrets", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-mcp-set-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.mcp.set",
      {
        scope: "global",
        servers: [
          {
            name: "remote",
            type: "http",
            url: "https://mcp.example/rpc",
            headers: [{ name: "Authorization", value: "Bearer mcp-secret" }],
            env: [{ name: "MCP_TOKEN", value: "env-secret" }],
          },
        ],
      },
      new AbortController().signal,
    );
    assertEquals(result, {
      scope: "global",
      sessionId: "",
      path: join(workDir, "mcp.json"),
      servers: [
        {
          name: "remote",
          type: "http",
          enabled: true,
          url: "https://mcp.example/rpc",
          headers: [{ name: "Authorization", valueConfigured: true }],
          env: [{ name: "MCP_TOKEN", valueConfigured: true }],
        },
      ],
    });
    assertEquals(JSON.stringify(result).includes("mcp-secret"), false);
    assertEquals(JSON.stringify(result).includes("env-secret"), false);
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "mcp.json")),
    );
    assertEquals(raw.mcpServers[0].headers[0].value, "Bearer mcp-secret");
    assertEquals(raw.mcpServers[0].env[0].value, "env-secret");
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core MCP list projects global configuration", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-mcp-list-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    await nodeRuntime.writeTextFile(
      join(workDir, "mcp.json"),
      JSON.stringify({
        mcpServers: [
          {
            name: "files",
            type: "stdio",
            command: "file-server",
            args: ["--root", "/tmp"],
            enabled: true,
          },
        ],
      }),
    );
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.mcp.list",
      { scope: "global" },
      new AbortController().signal,
    );
    assertEquals(result, {
      scope: "global",
      sessionId: "",
      path: join(workDir, "mcp.json"),
      servers: [
        {
          name: "files",
          type: "stdio",
          enabled: true,
          command: "file-server",
          args: ["--root", "/tmp"],
        },
      ],
    });
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core skills list projects shared skill state", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-skills-list-",
  });
  try {
    const projectDir = join(workDir, "project");
    const skillDir = join(projectDir, ".opensac", "skills", "alpha");
    await nodeRuntime.mkdir(skillDir, { recursive: true });
    await nodeRuntime.writeTextFile(join(skillDir, "SKILL.md"), "# Alpha\n");
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    settings.skillsDir = join(workDir, "global-skills");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.skills.list",
      { cwd: projectDir },
      new AbortController().signal,
    );
    const view = result as {
      cwd: string;
      skills: {
        name: string;
        description: string;
        source: string;
        enabled: boolean;
      }[];
    };
    assertEquals(view.cwd, projectDir);
    assertEquals(
      view.skills.find((skill) => skill.name === "alpha"),
      {
        name: "alpha",
        description: "Alpha",
        source: "project",
        enabled: true,
      },
    );
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core skills set persists disabled state", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-skills-set-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const projectDir = join(workDir, "project");
    const skillDir = join(projectDir, ".opensac", "skills", "alpha");
    await nodeRuntime.mkdir(skillDir, { recursive: true });
    await nodeRuntime.writeTextFile(join(skillDir, "SKILL.md"), "# Alpha\n");
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    settings.skillsDir = join(workDir, "global-skills");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.skills.set",
      { cwd: projectDir, name: "alpha", enabled: false },
      new AbortController().signal,
    );
    assertEquals(result, {
      name: "alpha",
      enabled: false,
      skillsDisabled: ["alpha"],
    });
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.skills.disabled, ["alpha"]);
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core application get returns a secret-safe settings view", async () => {
  const settings = defaultSettings();
  settings.defaultMode = "plan";
  settings.enablePlanTool = true;
  settings.contextFiles = { enabled: true, extraFiles: ["AGENTS.md"] };
  settings.imageGeneration = {
    enabled: true,
    provider: "openai",
    apiType: "openai-images",
    baseUrl: "https://images.example/v1",
    model: "image-model",
    token: "secret-image-token",
  };
  const handler = createProductionCoreExtensionHandler(settings);
  const result = await handler(
    "manage.application.get",
    {},
    new AbortController().signal,
  );
  const view = result as {
    defaults: {
      defaultMode: string;
      enablePlanTool: boolean;
      enableArtifact: boolean;
      enableACPArtifact: boolean;
      authored: boolean;
      updateCheck: boolean;
    };
    contextFiles: { enabled: boolean; extraFiles: string[] };
    imageGeneration: { tokenConfigured: boolean };
  };
  assertEquals(view.defaults, {
    defaultMode: "plan",
    enablePlanTool: true,
    enableArtifact: false,
    enableACPArtifact: false,
    authored: false,
    updateCheck: true,
  });
  assertEquals(view.contextFiles, {
    enabled: true,
    extraFiles: ["AGENTS.md"],
  });
  assertEquals(view.imageGeneration.tokenConfigured, true);
  assertEquals(JSON.stringify(result).includes("secret-image-token"), false);
});

test("production Core application patch persists allowed sections", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-application-patch-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.application.patch",
      {
        patch: {
          defaults: { defaultMode: "plan", enablePlanTool: true },
          contextFiles: { enabled: true, extraFiles: ["AGENTS.md"] },
        },
      },
      new AbortController().signal,
    );
    const view = result as {
      defaults: { defaultMode: string; enablePlanTool: boolean };
      contextFiles: { enabled: boolean; extraFiles: string[] };
    };
    assertEquals(view.defaults.defaultMode, "plan");
    assertEquals(view.defaults.enablePlanTool, true);
    assertEquals(view.contextFiles, {
      enabled: true,
      extraFiles: ["AGENTS.md"],
    });
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.defaultMode, "plan");
    assertEquals(raw.enablePlanTool, true);
    assertEquals(raw.contextFiles, {
      enabled: true,
      extraFiles: ["AGENTS.md"],
    });
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core provider discovery uses the Core provider boundary", async () => {
  let port = 0;
  let resolvePort!: () => void;
  const portReady = new Promise<void>((resolve) => {
    resolvePort = resolve;
  });
  const server = nodeRuntime.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => {
        port = address.port;
        resolvePort();
      },
    },
    (request) => {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/models") {
        return new Response("not found", { status: 404 });
      }
      if (request.headers.get("authorization") !== "Bearer discover-secret") {
        return new Response("unauthorized", { status: 401 });
      }
      return Response.json({
        data: [
          {
            id: "discovered-model",
            name: "Discovered Model",
            context_length: 64000,
            max_output_tokens: 8192,
            input: ["text", "image"],
          },
        ],
      });
    },
  );
  await portReady;
  try {
    const settings = defaultSettings();
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.providers.discover",
      {
        api: "openai-chat",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "discover-secret",
      },
      new AbortController().signal,
    );
    assertEquals(result, {
      models: [
        {
          id: "discovered-model",
          name: "Discovered Model",
          contextWindow: 64000,
          maxTokens: 8192,
          input: ["text", "image"],
        },
      ],
    });
    assertEquals(JSON.stringify(result).includes("discover-secret"), false);
  } finally {
    await server.shutdown();
  }
});

test("production Core provider test pings through the Core provider factory", async () => {
  const model = {
    id: "fake-model",
    name: "Fake",
    provider: "fake",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 1000,
  };
  const provider = {
    chat: async function* () {
      yield { type: 6 };
    },
    name: () => "fake",
    api: () => "fake",
    models: () => [model],
    getModel: () => model,
  };
  const settings = defaultSettings();
  const createHandler = createProductionCoreExtensionHandler as unknown as (
    settings: Settings,
    options: { createProvider: typeof createFactoryProvider },
  ) => CoreExtensionHandler;
  const handler = createHandler(settings, {
    createProvider: () => ({ provider, model }),
  });
  const result = (await handler(
    "manage.providers.test",
    { provider: "fake", model: "fake-model" },
    new AbortController().signal,
  )) as {
    ok: boolean;
    provider: string;
    model: string;
    latencyMs: number;
  };
  assertEquals(result.ok, true);
  assertEquals(result.provider, "fake");
  assertEquals(result.model, "fake-model");
  assertEquals(result.latencyMs >= 0, true);
});

test("production Core provider save persists a secret-safe catalog", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-provider-save-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    settings.providers = {};
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.providers.save",
      {
        id: "custom",
        apiKey: "secret-custom-key",
        provider: {
          api: "openai-chat",
          models: [{ id: "custom-model", name: "Custom" }],
        },
      },
      new AbortController().signal,
    );
    const custom = (
      result as {
        providers: {
          name: string;
          modelCount: number;
          maskedKey: string;
          apiKeyConfigured: boolean;
          models?: { id: string; name: string }[];
        }[];
      }
    ).providers.find((provider) => provider.name === "custom");
    assertEquals(custom, {
      name: "custom",
      modelCount: 1,
      models: [{ id: "custom-model", name: "Custom" }],
      maskedKey: "sec***key",
      apiKeyConfigured: true,
    });
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.providers.custom.apiKey, "secret-custom-key");
    assertEquals(JSON.stringify(result).includes("secret-custom-key"), false);
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core provider delete removes a global override", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-provider-delete-",
  });
  const previous = nodeRuntime.env.get("OPENSAC_DIR");
  nodeRuntime.env.set("OPENSAC_DIR", workDir);
  try {
    nodeRuntime.writeTextFileSync(
      join(workDir, "settings.json"),
      JSON.stringify({
        providers: {
          custom: {
            api: "openai-chat",
            models: [{ id: "custom-model" }],
          },
        },
      }),
    );
    const settings = defaultSettings();
    settings.sessionDir = join(workDir, "sessions");
    settings.defaultProvider = "keep";
    const handler = createProductionCoreExtensionHandler(settings);
    const result = await handler(
      "manage.providers.delete",
      { id: "custom" },
      new AbortController().signal,
    );
    assertEquals(
      (result as { providers: { name: string }[] }).providers.some(
        (provider) => provider.name === "custom",
      ),
      false,
    );
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(workDir, "settings.json")),
    );
    assertEquals(raw.providers.custom, undefined);
  } finally {
    if (previous === undefined) nodeRuntime.env.delete("OPENSAC_DIR");
    else nodeRuntime.env.set("OPENSAC_DIR", previous);
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host forwards reverse-request transport to session runtimes", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-reverse-",
  });
  let received: unknown;
  try {
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "test-provider",
      modelID: "test-model",
      reverseRequest: () =>
        Promise.resolve({ jsonrpc: "2.0" as const, id: null, result: null }),
      dependencies: {
        createSessionRuntime: (input) => {
          received = input.reverseRequest;
          return new FakeSessionRuntime(input.sessionId);
        },
      },
    });
    await host.createSession({ workDir });
    assertEquals(typeof received, "function");
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host opens a persisted session through its factory", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-open-",
  });
  const opened: string[] = [];
  try {
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "test-provider",
      modelID: "test-model",
      dependencies: {
        createSessionRuntime: (input) =>
          new FakeSessionRuntime(input.sessionId),
        openSessionRuntime: (input) => {
          opened.push(input.sessionId);
          return new FakeSessionRuntime(input.sessionId);
        },
      },
    });
    const session = await host.openSession({ sessionId: "persisted-1" });
    assertEquals(session.sessionId, "persisted-1");
    assertEquals(opened, ["persisted-1"]);
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host creates, prompts, cancels, and closes one session runtime", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-host-",
  });
  const created: FakeSessionRuntime[] = [];
  const options: CoreRuntimeHostOptions = {
    source: SOURCE_ACP,
    workDir,
    settings: defaultSettings(),
    providerName: "test-provider",
    modelID: "test-model",
    dependencies: {
      newId: () => `session-${created.length + 1}`,
      createSessionRuntime: () => {
        const runtime = new FakeSessionRuntime(`session-${created.length + 1}`);
        created.push(runtime);
        return runtime;
      },
    },
  };

  try {
    const host = await createCoreRuntimeHost(options);
    const session = await host.createSession({ workDir });
    assertEquals(session.sessionId, "session-1");
    assertEquals(created.length, 1);

    const accepted = await host.prompt({
      sessionId: session.sessionId,
      text: "hello",
    });
    assertEquals(accepted.runId, "session-1-run");
    assertEquals(created[0].events, ["prompt:hello"]);

    const events = host.subscribeRunEvents(session.sessionId, accepted.runId);
    const first = await events.next();
    assertEquals(first.done, false);
    if (first.done) throw new Error("expected a runtime event");
    assertEquals(first.value.eventType, "run_started");
    assertEquals(first.value.sequence, 1);

    await host.cancelRun({
      sessionId: session.sessionId,
      runId: accepted.runId,
    });
    assertEquals(created[0].cancelled, [accepted.runId]);

    await host.closeSession({ sessionId: session.sessionId });
    assertEquals(created[0].closed, true);
    await host.close();
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host reuses the runtime for a session opened again", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-host-",
  });
  const created: FakeSessionRuntime[] = [];

  try {
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "test-provider",
      modelID: "test-model",
      dependencies: {
        createSessionRuntime: () => {
          const runtime = new FakeSessionRuntime(
            `session-${created.length + 1}`,
          );
          created.push(runtime);
          return runtime;
        },
      },
    });

    const session = await host.createSession({ workDir });
    const opened = await host.openSession({ sessionId: session.sessionId });
    assertEquals(opened.sessionId, session.sessionId);
    assertEquals(created.length, 1);

    // Reopening a resident session under another front end rebinds the entry
    // source instead of keeping the first opener's policy source.
    const rebound = await host.openSession({
      sessionId: session.sessionId,
      source: "web",
    });
    assertEquals(rebound.source, "web");
    assertEquals(created[0].sources, ["web"]);
    assertEquals(created.length, 1);

    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("Core Runtime Host routes skill, prepared-input, and capability projections", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-host-",
  });
  try {
    class CapabilityRuntime extends FakeSessionRuntime {
      skill: { name: string; active: boolean } | undefined;

      setSkillActive(input: { name: string; active: boolean }): Promise<void> {
        this.skill = input;
        return Promise.resolve();
      }

      listSkills() {
        return Promise.resolve([
          {
            name: "review",
            source: "project",
            description: "Review skill",
            active: this.skill?.active === true,
          },
        ]);
      }

      prepareInput(input: { name: string; mediaType: string }) {
        return Promise.resolve({
          resourceId: "resource-1",
          kind: "image",
          relativePath: ".opensac/inputs/resource-1",
          filename: input.name,
          mediaType: input.mediaType,
          bytes: 2,
        });
      }

      capabilityView() {
        return Promise.resolve({
          sandbox: { enabled: true, available: true },
        });
      }
    }
    const created: CapabilityRuntime[] = [];
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings: defaultSettings(),
      providerName: "test-provider",
      modelID: "test-model",
      dependencies: {
        createSessionRuntime: (input) => {
          const runtime = new CapabilityRuntime(input.sessionId);
          created.push(runtime);
          return runtime;
        },
      },
    });
    const session = await host.createSession({ workDir });

    assertEquals(
      await host.listSessionSkills({
        sessionId: session.sessionId,
      }),
      [
        {
          name: "review",
          source: "project",
          description: "Review skill",
          active: false,
        },
      ],
    );
    await host.setSessionSkill?.({
      sessionId: session.sessionId,
      name: "review",
      active: true,
    });
    assertEquals(created[0].skill, { name: "review", active: true });
    assertEquals(
      await host.listSessionSkills({
        sessionId: session.sessionId,
      }),
      [
        {
          name: "review",
          source: "project",
          description: "Review skill",
          active: true,
        },
      ],
    );

    assertEquals(
      await host.prepareInput({
        sessionId: session.sessionId,
        name: "clipboard.png",
        mediaType: "image/png",
        contentBase64: "aGk=",
      }),
      {
        resourceId: "resource-1",
        kind: "image",
        relativePath: ".opensac/inputs/resource-1",
        filename: "clipboard.png",
        mediaType: "image/png",
        bytes: 2,
      },
    );
    assertEquals(
      await host.sessionCapabilities({
        sessionId: session.sessionId,
      }),
      { sandbox: { enabled: true, available: true } },
    );

    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("production Core settings, env, and catalog documents round-trip through the host", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-docs-",
    });
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });

      // Effective and global documents read fresh from disk.
      const effective = await host.settingsDocument({
        scope: "effective",
        workDir,
      });
      assertEquals(effective.defaultMode, "yolo");
      const global = await host.settingsDocument({ scope: "global" });
      assertEquals(global.defaultProvider, undefined);

      // A sparse global patch persists and refreshes the shared snapshot the
      // Core closures hold (the settings staleness fix).
      const updated = await host.updateSettingsDocument({
        scope: "global",
        updates: {
          defaultProvider: "custom-x",
          defaultModel: "custom-model",
        },
        workDir,
      });
      assertEquals(updated.defaultProvider, "custom-x");
      assertEquals(settings.defaultProvider, "custom-x");

      // Project patches land in the work directory's project settings.
      await host.updateSettingsDocument({
        scope: "project",
        updates: { defaultMode: "agent" },
        workDir,
      });
      assertEquals(
        (await host.settingsDocument({ scope: "effective", workDir }))
          .defaultMode,
        "agent",
      );

      // The catalog covers built-in presets with their resolved models.
      const catalog = await host.providerCatalog({ workDir });
      const preset = catalog.find((entry) => entry.id === "deepseek-openai");
      assert(preset !== undefined);
      assertEquals(preset.isDefault, false);
      assert(preset.models.length > 0);

      // Pair validation resolves through the factory and reports raw causes.
      await host.validateProviderModel({
        providerID: "deepseek-openai",
        modelID: "deepseek-v4-flash",
        workDir,
      });
      const failure = await assertRejects(() =>
        host.validateProviderModel({
          providerID: "nope",
          modelID: "nope",
          workDir,
        }),
      );
      assertStringIncludes(
        (failure as Error).message,
        "unknown provider: nope",
      );

      // Env documents replace wholesale: missing names are removed.
      assertEquals(await host.envDocument(), {});
      assertEquals(await host.updateEnvDocument({ vars: { A: "1", B: "2" } }), {
        A: "1",
        B: "2",
      });
      assertEquals(await host.updateEnvDocument({ vars: { B: "3" } }), {
        B: "3",
      });

      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("production Core session context updates rule and extra context", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-context-",
    });
    const model: Model = {
      id: "mock-model",
      name: "Mock Model",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    };
    const provider = new MockProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      const updated = await host.setSessionContext({
        sessionId: session.sessionId,
        ruleContent: "rules",
        extraContext: "extra",
      });
      assertEquals(updated, { ruleContent: "rules", extraContext: "extra" });
      assertEquals(
        await host.sessionContext({ sessionId: session.sessionId }),
        {
          ruleContent: "rules",
          extraContext: "extra",
        },
      );
      // Absent fields keep their current value.
      const merged = await host.setSessionContext({
        sessionId: session.sessionId,
        extraContext: "more",
      });
      assertEquals(merged, { ruleContent: "rules", extraContext: "more" });
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("production Core expert binding and fork stay Core-owned", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-expert-",
    });
    const model: Model = {
      id: "mock-model",
      name: "Mock Model",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    };
    const provider = new MockProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });

      // Forking needs one completed conversation turn in the source session.
      const accepted = await host.prompt({
        sessionId: session.sessionId,
        text: "hi",
      });
      const drained: CoreRuntimeEvent[] = [];
      for await (const event of host.subscribeRunEvents(
        session.sessionId,
        accepted.runId,
      )) {
        drained.push(event);
      }
      assertEquals(drained.at(-1)?.terminal, true);

      // Built-in expert bundles are discoverable through the neutral surface.
      const experts = await host.listExperts({
        sessionId: session.sessionId,
      });
      assert(experts.length > 0);
      const builtin = experts.find((entry) => entry.source === "builtin");
      assert(builtin !== undefined);
      const bundle = await host.inspectExpert({
        sessionId: session.sessionId,
        expertId: builtin.name,
      });
      assertEquals(bundle.name, builtin.name);

      // Binding persists on the session and unbinding clears it.
      assertEquals(await host.expertState({ sessionId: session.sessionId }), {
        expertId: "",
      });
      assertEquals(
        await host.setExpert({
          sessionId: session.sessionId,
          expertId: builtin.name,
        }),
        { expertId: builtin.name },
      );
      const other = experts.find(
        (entry) => entry.name !== builtin.name && entry.invalid !== true,
      );
      if (other !== undefined) {
        // Switching one bound expert to another requires a fork.
        await assertRejects(() =>
          host.setExpert({
            sessionId: session.sessionId,
            expertId: other.name,
          }),
        );
        // The Core-owned fork applies the expert only to the child branch.
        const child = await host.forkSession({
          sessionId: session.sessionId,
          expertId: other.name,
          titleMode: "",
        });
        assert(child.sessionId !== session.sessionId);
        assertEquals(await host.expertState({ sessionId: session.sessionId }), {
          expertId: builtin.name,
        });
        assertEquals(await host.expertState({ sessionId: child.sessionId }), {
          expertId: other.name,
        });
      }
      assertEquals(
        await host.setExpert({ sessionId: session.sessionId, expertId: "" }),
        { expertId: "" },
      );
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("production Core session config defaults, applies, and persists atomically", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-session-config-",
    });
    const modelA: Model = {
      id: "model-a",
      name: "Model A",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    };
    const modelB: Model = {
      ...modelA,
      id: "model-b",
      name: "Model B",
      reasoning: true,
    };
    const provider = new MockProvider("mock", [modelA, modelB], []);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      settings.defaultMode = "agent";
      settings.defaultThinkingLevel = "low";
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: modelA.id,
        dependencies: createProductionCoreRuntimeDependencies(
          settings,
          (_settings, _providerName, modelID) => {
            const model =
              modelID === modelA.id
                ? modelA
                : modelID === modelB.id
                  ? modelB
                  : undefined;
            if (model === undefined) {
              throw new Error(`unknown model ${JSON.stringify(modelID)}`);
            }
            return { provider, model };
          },
        ),
      });
      try {
        // A session created without an explicit mode resolves the Core-owned
        // settings default instead of leaving an empty/mismatched mode.
        const session = await host.createSession({ workDir });
        assertEquals(session.mode, "agent");
        assertEquals(session.modelID, "model-a");
        assertEquals(session.thinkingLevel, "low");

        const updated = await host.setSessionConfig({
          sessionId: session.sessionId,
          providerName: "mock",
          modelID: "model-b",
          mode: "os",
          thinkingLevel: "high",
        });
        assertEquals(updated.providerName, "mock");
        assertEquals(updated.modelID, "model-b");
        assertEquals(updated.mode, "os");
        assertEquals(updated.thinkingLevel, "high");

        // A rejected patch must not half-apply the earlier valid fields.
        await assertRejects(
          () =>
            host.setSessionConfig({
              sessionId: session.sessionId,
              providerName: "mock",
              modelID: "missing-model",
              mode: "agent",
              thinkingLevel: "max",
            }),
          /unknown model/,
        );
        const unchanged = await host.setSessionConfig({
          sessionId: session.sessionId,
        });
        assertEquals(unchanged.modelID, "model-b");
        assertEquals(unchanged.mode, "os");
        assertEquals(unchanged.thinkingLevel, "high");

        await host.closeSession({ sessionId: session.sessionId });
        const reopened = await host.openSession({
          sessionId: session.sessionId,
          source: SOURCE_TUI,
        });
        assertEquals(reopened.providerName, "mock");
        assertEquals(reopened.modelID, "model-b");
        assertEquals(reopened.mode, "os");
        assertEquals(reopened.thinkingLevel, "high");
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
      closeDatabases();
    }
  });
});

test("Core session config and capabilities persist after a completed run", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-post-run-config-",
    });
    const model: Model = {
      id: "mock-model",
      name: "Mock Model",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    };
    const provider = new MockProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "stop" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({ workDir });
        const accepted = await host.prompt({
          sessionId: session.sessionId,
          text: "hi",
        });
        for await (const _event of host.subscribeRunEvents(
          session.sessionId,
          accepted.runId,
        )) {
          // drain to terminal; the run leaves a released lease tombstone
        }
        const updated = await host.setSessionConfig({
          sessionId: session.sessionId,
          mode: "os",
          thinkingLevel: "high",
        });
        assertEquals(updated.mode, "os");
        assertEquals(updated.thinkingLevel, "high");
        const capability = await host.setSessionCapability({
          sessionId: session.sessionId,
          id: "browser",
          enabled: true,
        });
        assertEquals(capability.browser.enabled, true);
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
      closeDatabases();
    }
  });
});

test("production Core session mode rejects pairing OS with an expert team", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-os-team-",
    });
    const model: Model = {
      id: "mock-model",
      name: "Mock Model",
      provider: "mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    };
    const provider = new MockProvider("mock", [model], []);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({ workDir });
        await host.setExpert({
          sessionId: session.sessionId,
          expertId: "software-company",
        });
        await assertRejects(
          () =>
            host.setSessionConfig({
              sessionId: session.sessionId,
              mode: "os",
            }),
          /cannot run an expert team/,
        );
        const unchanged = await host.openSession({
          sessionId: session.sessionId,
        });
        assert(unchanged.mode !== "os");

        // The reverse order is rejected too: bind the team after OS is active.
        await host.setExpert({
          sessionId: session.sessionId,
          expertId: "",
        });
        const osView = await host.setSessionConfig({
          sessionId: session.sessionId,
          mode: "os",
        });
        assertEquals(osView.mode, "os");
        await assertRejects(
          () =>
            host.setExpert({
              sessionId: session.sessionId,
              expertId: "software-company",
            }),
          /cannot run an expert team/,
        );
        assertEquals(
          (await host.expertState({ sessionId: session.sessionId })).expertId,
          "",
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

/** Records the tool surface of the latest chat request. */
class RecordingProvider extends MockProvider {
  lastToolNames: string[] = [];

  override async *chat(
    params: import("../provider/types.ts").ChatParams,
  ): AsyncGenerator<import("../provider/types.ts").StreamEvent> {
    this.lastToolNames = (params.tools ?? []).map((tool) => tool.name);
    yield* super.chat(params);
  }
}

/** Holds the chat stream open until the run aborts (long-role simulation). */
class HangingProvider extends MockProvider {
  override async *chat(
    params: import("../provider/types.ts").ChatParams,
  ): AsyncGenerator<import("../provider/types.ts").StreamEvent> {
    await new Promise<void>((resolve) => {
      if (params.abort?.aborted === true) {
        resolve();
        return;
      }
      params.abort?.addEventListener("abort", () => resolve(), { once: true });
    });
    yield {
      type: streamError,
      error: new DOMException("The operation was aborted.", "AbortError"),
    };
  }
}

/**
 * Holds the first chat open until cancellation, then takes a moment to
 * terminalize. Used to prove a cancel request waits for the durable Run
 * instead of letting the next prompt race its still-active row.
 */
class SlowAbortProvider extends MockProvider {
  #calls = 0;

  override async *chat(
    params: import("../provider/types.ts").ChatParams,
  ): AsyncGenerator<import("../provider/types.ts").StreamEvent> {
    this.#calls++;
    if (this.#calls > 1) {
      yield { type: streamTextDelta, textDelta: "second" };
      yield { type: streamDone, stopReason: "end_turn" };
      return;
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        setTimeout(resolve, 25);
      };
      if (params.abort?.aborted === true) {
        finish();
        return;
      }
      params.abort?.addEventListener("abort", finish, { once: true });
    });
    yield {
      type: streamError,
      error: new DOMException("The operation was aborted.", "AbortError"),
    };
  }
}

test("production Core plan turns persist a version and bind confirmation", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-plan-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new ScriptedCoreProvider(model, [
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "Inspect the repository" },
        { type: streamDone, stopReason: "stop" },
      ],
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "Implementing" },
        { type: streamDone, stopReason: "stop" },
      ],
    ]);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({
          workDir,
          mode: "agent",
        });
        const planRun = await host.prompt({
          sessionId: session.sessionId,
          text: "/plan inspect",
        });
        let text = "";
        for await (const event of host.subscribeRunEvents(
          session.sessionId,
          planRun.runId,
        )) {
          const agentEvent = coreEventToAgentEvent(event);
          if (agentEvent?.type === EVENT_TEXT_DELTA) {
            text += agentEvent.textDelta ?? "";
          }
        }
        const match = /\/plan execute ([0-9a-f]+)/.exec(text);
        assert(match !== null, "plan footer must carry the version");
        const version = match![1];
        const planTools = (provider.chatParams[0].tools ?? []).map(
          (tool) => tool.name,
        );
        assertEquals(planTools.includes("write"), false);
        assertEquals(planTools.includes("read"), true);
        // Let the host finish its terminal cleanup and release admission.
        await new Promise<void>((resolve) => setTimeout(resolve, 20));

        const confirmRun = await host.prompt({
          sessionId: session.sessionId,
          text: `/plan execute ${version}`,
        });
        for await (const _event of host.subscribeRunEvents(
          session.sessionId,
          confirmRun.runId,
        )) {
          // drain
        }
        const confirmCall = provider.chatParams.findLast((params) =>
          params.messages.some((message) => {
            if (message.content === `/plan execute ${version}`) return true;
            return (message.contents ?? []).some(
              (block) =>
                block.type === "text" &&
                block.text === `/plan execute ${version}`,
            );
          }),
        );
        assert(confirmCall !== undefined, "confirmation request was sent");
        const confirmTools = (confirmCall!.tools ?? []).map(
          (tool) => tool.name,
        );
        assertEquals(confirmTools.includes("write"), true);
        assertEquals(
          await host.pendingDecisions({ sessionId: session.sessionId }),
          [],
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

const CORE_TEST_MODEL: Model = {
  id: "mock-model",
  name: "Mock Model",
  provider: "mock",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 1024,
};

/** Scripted per-call provider for Core background approval review tests. */
class ScriptedCoreProvider extends MockProvider {
  readonly scripted: StreamEvent[][];
  readonly chatParams: ChatParams[] = [];

  constructor(model: Model, scripted: StreamEvent[][]) {
    super("mock", [model], []);
    this.scripted = scripted;
  }

  override async *chat(params: ChatParams): AsyncGenerator<StreamEvent> {
    const index = this.chatParams.length;
    this.chatParams.push(params);
    const events = this.scripted[index] ?? [
      { type: streamStart },
      { type: streamDone, stopReason: "end_turn" },
    ];
    for (const event of events) {
      if (params.abort?.aborted === true) {
        yield {
          type: streamError,
          error: new DOMException("The operation was aborted.", "AbortError"),
        };
        return;
      }
      yield event;
    }
  }
}

/**
 * One main-turn tool call followed by a reviewer call and, when the tool runs,
 * a final continuation turn.
 */
function coreWriteReviewScript(input: {
  path: string;
  review?: Record<string, unknown>;
}): StreamEvent[][] {
  return [
    [
      { type: streamStart },
      {
        type: streamToolCall,
        toolCall: {
          id: "write-call",
          name: "write",
          arguments: JSON.stringify({ path: input.path, content: "ok" }),
        },
      },
      { type: streamDone, stopReason: "toolUse" },
    ],
    input.review === undefined
      ? [
          { type: streamStart },
          { type: streamTextDelta, textDelta: "no verdict" },
          { type: streamDone, stopReason: "end_turn" },
        ]
      : [
          { type: streamStart },
          {
            type: streamToolCall,
            toolCall: {
              id: "review-call",
              name: approvalReviewToolName,
              arguments: JSON.stringify(input.review),
            },
          },
          { type: streamDone, stopReason: "toolUse" },
        ],
    [
      { type: streamStart },
      { type: streamTextDelta, textDelta: "done" },
      { type: streamDone, stopReason: "end_turn" },
    ],
  ];
}

async function waitForCoreCondition(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test("production Core background AI review allows without a manual reverse request", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-review-allow-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new ScriptedCoreProvider(
      model,
      coreWriteReviewScript({
        path: "approved.txt",
        review: {
          verdict: "allow",
          reasonCode: "within_intent",
          summary: "requested file",
        },
      }),
    );
    const notifications: Array<{
      method: string;
      params?: Record<string, unknown>;
    }> = [];
    const reverseRequests: string[] = [];
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      settings.approval = {
        ...(settings.approval ?? {}),
        aiAutoReview: true,
        confirmBeforeWrite: true,
      };
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        notify: (method, params) => {
          notifications.push({
            method,
            params: params as Record<string, unknown> | undefined,
          });
        },
        reverseRequest: (_id, method) => {
          reverseRequests.push(method);
          return Promise.resolve({
            jsonrpc: "2.0" as const,
            id: null,
            result: null,
          });
        },
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({ workDir, mode: "agent" });
        const accepted = await host.prompt({
          sessionId: session.sessionId,
          text: "create approved.txt",
        });
        for await (const _event of host.subscribeRunEvents(
          session.sessionId,
          accepted.runId,
        )) {
          // drain to terminal
        }
        assertEquals(
          notifications
            .filter((entry) => entry.method === "approval.review")
            .map((entry) => entry.params?.state),
          ["reviewing", "approved"],
        );
        assertEquals(reverseRequests, []);
        assertEquals(
          nodeRuntime.readTextFileSync(join(workDir, "approved.txt")),
          "ok",
        );
        assertEquals(
          await host.pendingDecisions({ sessionId: session.sessionId }),
          [],
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core background AI review denies a failed review without waiting", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-review-fail-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new ScriptedCoreProvider(
      model,
      coreWriteReviewScript({ path: "blocked.txt" }),
    );
    const notifications: Array<{
      method: string;
      params?: Record<string, unknown>;
    }> = [];
    const reverseRequests: string[] = [];
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      settings.approval = {
        ...(settings.approval ?? {}),
        aiAutoReview: true,
        confirmBeforeWrite: true,
      };
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        notify: (method, params) => {
          notifications.push({
            method,
            params: params as Record<string, unknown> | undefined,
          });
        },
        reverseRequest: (_id, method) => {
          reverseRequests.push(method);
          return Promise.resolve({
            jsonrpc: "2.0" as const,
            id: null,
            result: null,
          });
        },
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({ workDir, mode: "agent" });
        const accepted = await host.prompt({
          sessionId: session.sessionId,
          text: "do not create blocked.txt",
        });
        for await (const _event of host.subscribeRunEvents(
          session.sessionId,
          accepted.runId,
        )) {
          // drain to terminal
        }
        assertEquals(reverseRequests, []);
        assertEquals(
          notifications
            .filter((entry) => entry.method === "approval.review")
            .map((entry) => [entry.params?.state, entry.params?.reasonCode]),
          [
            ["reviewing", undefined],
            ["denied", "review_failed"],
          ],
        );
        let exists = true;
        try {
          nodeRuntime.statSync(join(workDir, "blocked.txt"));
        } catch {
          exists = false;
        }
        assertEquals(exists, false);
        assertEquals(
          await host.pendingDecisions({ sessionId: session.sessionId }),
          [],
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core background AI review take-over opens manual approval", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-review-takeover-",
    });
    const model = CORE_TEST_MODEL;
    let reviewAborted = false;
    const provider = new MockProvider("mock", [model], []);
    const scripted: StreamEvent[][] = [
      [
        { type: streamStart },
        {
          type: streamToolCall,
          toolCall: {
            id: "write-call",
            name: "write",
            arguments: JSON.stringify({ path: "manual.txt", content: "ok" }),
          },
        },
        { type: streamDone, stopReason: "toolUse" },
      ],
      [],
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "done" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    ];
    let callIndex = 0;
    provider.chat = async function* (params: ChatParams) {
      const index = callIndex++;
      if (index === 1) {
        yield { type: streamStart };
        await new Promise<void>((resolve) => {
          if (params.abort?.aborted === true) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 3_000);
          params.abort?.addEventListener(
            "abort",
            () => {
              reviewAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        yield {
          type: streamError,
          error: new DOMException("The operation was aborted.", "AbortError"),
        };
        return;
      }
      for (const event of scripted[index] ?? []) {
        if (params.abort?.aborted === true) {
          yield {
            type: streamError,
            error: new DOMException("The operation was aborted.", "AbortError"),
          };
          return;
        }
        yield event;
      }
    };
    const notifications: Array<{
      method: string;
      params?: Record<string, unknown>;
    }> = [];
    const reverseRequests: Array<{
      method: string;
      requestId: string;
      params: Record<string, unknown>;
      resolve: (approved: boolean) => void;
    }> = [];
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      settings.approval = {
        ...(settings.approval ?? {}),
        aiAutoReview: true,
        confirmBeforeWrite: true,
      };
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        notify: (method, params) => {
          notifications.push({
            method,
            params: params as Record<string, unknown> | undefined,
          });
        },
        reverseRequest: (id, method, params) =>
          new Promise((resolve) => {
            reverseRequests.push({
              method,
              requestId: String(id),
              params: (params ?? {}) as Record<string, unknown>,
              resolve: (approved) =>
                resolve({
                  jsonrpc: "2.0",
                  id,
                  result: { approved },
                }),
            });
          }),
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      try {
        const session = await host.createSession({ workDir, mode: "agent" });
        const accepted = await host.prompt({
          sessionId: session.sessionId,
          text: "create manual.txt",
        });
        const runDone = (async () => {
          for await (const _event of host.subscribeRunEvents(
            session.sessionId,
            accepted.runId,
          )) {
            // drain to terminal
          }
        })();
        await waitForCoreCondition(
          () =>
            notifications.some(
              (entry) =>
                entry.method === "approval.review" &&
                entry.params?.state === "reviewing",
            ),
          "reviewing notification",
        );
        const reviewing = notifications.find(
          (entry) =>
            entry.method === "approval.review" &&
            entry.params?.state === "reviewing",
        );
        const requestId = String(reviewing?.params?.requestId ?? "");
        assert(requestId !== "");
        assert(host.takeOverApprovalReview !== undefined);
        await host.takeOverApprovalReview({
          sessionId: session.sessionId,
          requestId,
        });
        await waitForCoreCondition(
          () => reverseRequests.length === 1,
          "manual approval request",
        );
        assertEquals(reverseRequests[0].method, "approval.request");
        assertEquals(reverseRequests[0].requestId, requestId);
        assertEquals(reverseRequests[0].params.approvalId, requestId);
        // The manual prompt carries the take-over audit metadata.
        assertEquals(
          typeof (
            reverseRequests[0].params.reviewAttempt as
              Record<string, unknown> | undefined
          )?.reasonCode,
          "string",
        );
        reverseRequests[0].resolve(true);
        await runDone;
        assert(reviewAborted);
        assertEquals(
          nodeRuntime.readTextFileSync(join(workDir, "manual.txt")),
          "ok",
        );
        assertEquals(
          notifications
            .filter((entry) => entry.method === "approval.review")
            .map((entry) => entry.params?.state)
            .at(-1),
          "approved",
        );
        assertEquals(
          await host.pendingDecisions({ sessionId: session.sessionId }),
          [],
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core delegate toggle registers the blocking tool on the shared registry", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-delegate-",
    });
    const model = CORE_TEST_MODEL;
    const recording = new RecordingProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider: recording,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      assertEquals(await host.delegateState({ sessionId: session.sessionId }), {
        enabled: false,
      });
      assertEquals(
        await host.setDelegate({
          sessionId: session.sessionId,
          enabled: true,
        }),
        { enabled: true },
      );
      assertEquals(await host.listAgents({ sessionId: session.sessionId }), []);

      // The blocking delegate tool joins every prompt's tool surface once
      // enabled and disappears again after disabling.
      const first = await host.prompt({
        sessionId: session.sessionId,
        text: "hi",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        first.runId,
      )) {
        // drain
      }
      assert(recording.lastToolNames.includes("delegate_subagent"));

      assertEquals(
        await host.setDelegate({
          sessionId: session.sessionId,
          enabled: false,
        }),
        { enabled: false },
      );
      const second = await host.prompt({
        sessionId: session.sessionId,
        text: "again",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        second.runId,
      )) {
        // drain
      }
      assert(!recording.lastToolNames.includes("delegate_subagent"));
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core ESM supervisor state and continuation are Core-owned", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-esm-",
    });
    const model = CORE_TEST_MODEL;
    const hanging = new HangingProvider("mock", [model], []);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider: hanging,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      assertEquals(await host.esmState({ sessionId: session.sessionId }), {
        objective: null,
        workerRunning: false,
        activeAgentId: "",
      });
      const created = await host.esmUpdate({
        sessionId: session.sessionId,
        action: "create",
        objective: "ship the release",
      });
      assertEquals(created.objective?.objective, "ship the release");
      assertEquals(created.objective?.status, "active");

      // A paused objective cannot auto-run: no continuation starts.
      const paused = await host.esmUpdate({
        sessionId: session.sessionId,
        action: "pause",
      });
      assertEquals(paused.objective?.status, "paused");
      assertEquals(await host.esmContinue({ sessionId: session.sessionId }), {
        runId: "",
        started: false,
      });

      // Resuming starts the Core-owned worker; stopping terminalizes it.
      await host.esmUpdate({
        sessionId: session.sessionId,
        action: "resume",
      });
      const continuation = await host.esmContinue({
        sessionId: session.sessionId,
      });
      assertEquals(continuation.started, true);
      assert(continuation.runId !== "");
      assertEquals(
        (await host.esmState({ sessionId: session.sessionId })).workerRunning,
        true,
      );
      const events: CoreRuntimeEvent[] = [];
      const drain = (async () => {
        for await (const event of host.subscribeRunEvents(
          session.sessionId,
          continuation.runId,
        )) {
          events.push(event);
        }
      })();
      await host.esmStop({ sessionId: session.sessionId });
      await drain;
      assertEquals(events.at(-1)?.eventType, "esm_finished");
      assertEquals(events.at(-1)?.payload.status, "cancelled");
      assertEquals(
        (await host.esmState({ sessionId: session.sessionId })).workerRunning,
        false,
      );
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core transient prompt answers over a read-only registry", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-transient-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new MockProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      const result = await host.transientPrompt({
        sessionId: session.sessionId,
        question: "what is this?",
      });
      assertEquals(result.answer, "hello");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core compact runs as an event-only run", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-compact-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new MockProvider(
      "mock",
      [model],
      [
        {
          type: streamToolCall,
          toolCall: {
            id: "compact-summary",
            name: checkpointToolName,
            arguments: JSON.stringify({ summary: "summary" }),
          },
        },
        { type: streamDone, stopReason: "toolUse" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      // Without conversation history the compaction is a completed no-op.
      const skipped = await host.compact({ sessionId: session.sessionId });
      const skippedEvents: CoreRuntimeEvent[] = [];
      for await (const event of host.subscribeRunEvents(
        session.sessionId,
        skipped.runId,
      )) {
        skippedEvents.push(event);
      }
      assertEquals(skippedEvents.at(-1)?.eventType, "run_finished");
      assertEquals(skippedEvents.at(-1)?.payload.compact, "skipped");

      // After one conversation turn the compaction runs to completion.
      const accepted = await host.prompt({
        sessionId: session.sessionId,
        text: "hi",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        accepted.runId,
      )) {
        // drain
      }
      const compacted = await host.compact({ sessionId: session.sessionId });
      const compactedEvents: CoreRuntimeEvent[] = [];
      for await (const event of host.subscribeRunEvents(
        session.sessionId,
        compacted.runId,
      )) {
        compactedEvents.push(event);
      }
      const terminal = compactedEvents.at(-1);
      assertEquals(terminal?.eventType, "run_finished");
      assertEquals(terminal?.payload.status, "completed");
      assertEquals(terminal?.payload.compact, "done");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core compact rejects while a live run owns the session lease", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-compact-busy-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new SlowAbortProvider("mock", [model], []);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      const accepted = await host.prompt({
        sessionId: session.sessionId,
        text: "hi",
      });
      const draining = (async () => {
        for await (const _event of host.subscribeRunEvents(
          session.sessionId,
          accepted.runId,
        )) {
          // drain
        }
      })();
      await assertRejects(
        () => host.compact({ sessionId: session.sessionId }),
        RuntimeLeaseBusyError,
        undefined,
        "compaction must not reuse a live run's lease",
      );
      await assertRejects(
        () =>
          host.setExpert({
            sessionId: session.sessionId,
            expertId: "software-company",
          }),
        Error,
        "expert binding cannot change while the session is running",
      );
      await host.cancelRun({
        sessionId: session.sessionId,
        runId: accepted.runId,
      });
      await draining;
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core session source and run policy reach the canonical run record", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-policy-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new MockProvider(
      "mock",
      [model],
      [
        { type: streamTextDelta, textDelta: "hello" },
        { type: streamDone, stopReason: "end_turn" },
      ],
    );
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({
        workDir,
        source: "cli",
        approvalPolicy: "print",
        questionPolicy: "unattended",
      });
      assertEquals(session.source, "cli");
      assertEquals(session.approvalPolicy, "print");
      assertEquals(session.questionPolicy, "unattended");

      const accepted = await host.prompt({
        sessionId: session.sessionId,
        text: "hi",
      });
      for await (const _event of host.subscribeRunEvents(
        session.sessionId,
        accepted.runId,
      )) {
        // drain
      }

      // The canonical run and intent keep the source and decision policy.
      const sessionDir = join(workDir, "sessions");
      const run = getDurableRun(sessionDir, accepted.runId);
      assert(run !== null);
      assertEquals(run.source, "cli");
      const intent = getExecutionIntent(sessionDir, run.intentId);
      assert(intent !== null);
      const policy = intent.policy as {
        source: string;
        approvalPolicy: string;
        questionPolicy: string;
      };
      assertEquals(policy.source, "cli");
      assertEquals(policy.approvalPolicy, "print");
      assertEquals(policy.questionPolicy, "unattended");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production Core cancel terminalizes the run before another prompt is admitted", () =>
  withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-cancel-",
    });
    const model = CORE_TEST_MODEL;
    const provider = new SlowAbortProvider("mock", [model], []);
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "mock",
        modelID: model.id,
        dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
          provider,
          model,
        })),
      });
      const session = await host.createSession({ workDir });
      const first = await host.prompt({
        sessionId: session.sessionId,
        text: "first",
      });
      const firstEvents: CoreRuntimeEvent[] = [];
      const draining = (async () => {
        for await (const event of host.subscribeRunEvents(
          session.sessionId,
          first.runId,
        )) {
          firstEvents.push(event);
        }
      })();

      const cancelled = await host.cancelRun({
        sessionId: session.sessionId,
        runId: first.runId,
      });
      await draining;

      // The cancel response is terminal and the stream carries exactly one
      // terminal event; no synthetic duplicate is published.
      assertEquals(cancelled.status, "cancelled");
      const terminals = firstEvents.filter((event) => event.terminal);
      assertEquals(terminals.length, 1);
      assertEquals(terminals[0].payload.status, "cancelled");

      // Awaiting the terminal transition is what makes the next prompt
      // admissible: the durable Run row is no longer active.
      const run = getDurableRun(join(workDir, "sessions"), first.runId);
      assert(run !== null);
      assertEquals(run.status, "cancelled");
      const second = await host.prompt({
        sessionId: session.sessionId,
        text: "second",
      });
      const secondEvents: CoreRuntimeEvent[] = [];
      for await (const event of host.subscribeRunEvents(
        session.sessionId,
        second.runId,
      )) {
        secondEvents.push(event);
      }
      assertEquals(secondEvents.at(-1)?.payload.status, "completed");
      await host.close();
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  }));

test("production prompt holds the execution lease the ownership fence revalidates", async () => {
  const workDir = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-lease-",
  });
  const model: Model = {
    id: "mock-model",
    name: "Mock Model",
    provider: "mock",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  };
  // Gate the mock stream so the lease assertions run while the run is live.
  let releaseStream!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  class GatedProvider extends MockProvider {
    override async *chat(params: ChatParams): AsyncGenerator<StreamEvent> {
      await gate;
      yield* super.chat(params);
    }
  }
  const provider = new GatedProvider(
    "mock",
    [model],
    [
      { type: streamTextDelta, textDelta: "hello" },
      { type: streamDone, stopReason: "end_turn" },
    ],
  );
  try {
    const settings = defaultSettings();
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir,
      settings,
      providerName: "mock",
      modelID: model.id,
      dependencies: createProductionCoreRuntimeDependencies(settings, () => ({
        provider,
        model,
      })),
    });
    const session = await host.createSession({ workDir });
    const accepted = await host.prompt({
      sessionId: session.sessionId,
      text: "hi",
    });
    const sessionDir = getSessionDir(settings);
    // Regression: the prompt path never acquired the execution admission, so
    // the ownership fence's final revalidation threw and every side-effecting
    // tool was blocked ("tool execution blocked by Runtime ownership fence").
    validateRuntimeLease(
      sessionDir,
      session.sessionId,
      accepted.runId,
      "execution",
    );

    releaseStream();
    for await (const _event of host.subscribeRunEvents(
      session.sessionId,
      accepted.runId,
    )) {
      // Drain to the terminal event.
    }
    // Terminal runs release the admission so the next run can acquire it
    // (the release lands on the generator's completion, after the terminal
    // event was published).
    for (let i = 0; i < 200; i++) {
      if (currentRuntimeLeaseBinding(sessionDir, session.sessionId) === null) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals(
      currentRuntimeLeaseBinding(sessionDir, session.sessionId),
      null,
    );
    const second = await host.prompt({
      sessionId: session.sessionId,
      text: "again",
    });
    validateRuntimeLease(
      sessionDir,
      session.sessionId,
      second.runId,
      "execution",
    );
    for await (const _event of host.subscribeRunEvents(
      session.sessionId,
      second.runId,
    )) {
      // Drain to the terminal event.
    }
    await host.close();
  } finally {
    await nodeRuntime.remove(workDir, { recursive: true });
  }
});

test("transcript reprints the durable branch that the live event log cannot see", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-transcript-",
    });
    try {
      const settings = defaultSettings();
      const sessionDir = join(workDir, "sessions");
      settings.sessionDir = sessionDir;
      const sessionId = "transcript-resume";

      // A conversation exactly as an earlier, finished run left it on disk.
      const manager = openOrCreateSession({
        workDir,
        sessionDir,
        id: sessionId,
      });
      manager.appendMessage({
        timestamp: new Date(1000),
        role: "user",
        content: "why is the build red",
      });
      manager.appendMessage({
        timestamp: new Date(2000),
        role: "assistant",
        contents: [{ type: "text", text: "because fmt failed" }],
      });
      // Runtime-injected guidance and tool traffic are not conversation turns
      // the user spoke, so a reprint must not render them as such.
      manager.appendMessage({
        timestamp: new Date(3000),
        role: "user",
        content: "injected skill guidance",
        systemInjected: true,
      });
      manager.appendMessage({
        timestamp: new Date(4000),
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        content: "exit code 1",
      });
      manager.appendMessage({
        timestamp: new Date(5000),
        role: "assistant",
        contents: [
          { type: "text", text: "part one" },
          { type: "thinking", thinking: "hidden reasoning" },
          { type: "text", text: "part two" },
        ],
      });

      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        await host.openSession({ sessionId });
        assertEquals(await host.transcript({ sessionId }), [
          { role: "user", text: "why is the build red" },
          { role: "assistant", text: "because fmt failed" },
          { role: "assistant", text: "part one\npart two" },
        ]);
        // The distinguishing property: this process never ran the session, so
        // the live log is empty and only the durable branch can reprint it.
        assertEquals(
          (await host.history({ sessionId })).length,
          0,
          "history is the live log, not the durable transcript",
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("transcript of a session with no conversation is empty, not an error", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-transcript-empty-",
    });
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        const session = await host.createSession({ workDir });
        assertEquals(
          await host.transcript({ sessionId: session.sessionId }),
          [],
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("openSession scoped to another work directory does not adopt the session", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-open-scope-",
    });
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      const otherCwd = join(workDir, "other-project");
      await nodeRuntime.mkdir(otherCwd, { recursive: true });
      const host = await createCoreRuntimeHost({
        source: SOURCE_ACP,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        const session = await host.createSession({ workDir: otherCwd });
        await host.closeSession({ sessionId: session.sessionId });
        // The same id resolved against a different work directory must fail
        // rather than be adopted under the wrong cwd.
        await assertRejects(
          () =>
            host.openSession({
              sessionId: session.sessionId,
              workDir,
            }),
          Error,
        );
        // Scoped to its own directory it opens normally.
        const reopened = await host.openSession({
          sessionId: session.sessionId,
          workDir: otherCwd,
        });
        assertEquals(reopened.sessionId, session.sessionId);
        assertEquals(reopened.workDir, otherCwd);
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("openSession scoped to the caller directory resolves a foreign Core startup dir", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-open-scoped-",
    });
    try {
      const settings = defaultSettings();
      settings.sessionDir = join(workDir, "sessions");
      // The shared Core started in one directory while this front end's project
      // is another: an unscoped open would resolve against the former and fail
      // for a session that really does exist in the latter.
      const coreStart = join(workDir, "core-start");
      await nodeRuntime.mkdir(coreStart, { recursive: true });
      const frontEndDir = join(workDir, "front-end");
      await nodeRuntime.mkdir(frontEndDir, { recursive: true });

      const manager = openOrCreateSession({
        workDir: frontEndDir,
        sessionDir: settings.sessionDir,
        id: "front-end-session",
      });
      manager.appendMessage({
        timestamp: new Date(1000),
        role: "user",
        content: "the turn made in the front end directory",
      });

      const host = await createCoreRuntimeHost({
        source: SOURCE_TUI,
        workDir: coreStart,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        // Scoped to the directory the listing found it in, it opens and its
        // durable transcript is projected.
        const view = await host.openSession({
          sessionId: "front-end-session",
          workDir: frontEndDir,
        });
        assertEquals(view.workDir, frontEndDir);
        assertEquals(await host.transcript({ sessionId: view.sessionId }), [
          { role: "user", text: "the turn made in the front end directory" },
        ]);
        // Left to the Core's own startup directory it correctly refuses rather
        // than adopting the session under a cwd that is not its own.
        await host.closeSession({ sessionId: view.sessionId });
        await assertRejects(
          () => host.openSession({ sessionId: "front-end-session" }),
          Error,
          "not found for cwd",
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("Core plugin projection reports discovery, trust, and loaded state", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-plugins-",
    });
    try {
      const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
      writePluginPackage(
        join(configDir, "plugins", "acme.search"),
        "acme.search",
        ["tools", "hooks"],
        ["beforeToolCall"],
      );
      trustPlugin("acme.search", "global");
      // A project package nobody trusted: discovered, never loaded.
      writePluginPackage(
        join(workDir, ".opensac", "plugins", "acme.untrusted"),
        "acme.untrusted",
        ["tools"],
        undefined,
      );

      const settings = defaultSettings();
      settings.sessionDir = join(configDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_TUI,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        const discovered = (await host.plugins?.()) ?? [];
        // The built-in layer leads the projection: the compiled-in capabilities
        // are what every session of this build actually runs, so they are
        // reported before any discovered package (proposal §6.4 item 1).
        const builtins = discovered.filter((view) => view.source === "builtin");
        assert(
          builtins.some((view) => view.id === "builtin:core-tools"),
          "the always-installed core tool set must be projected",
        );
        const providers = builtins.find(
          (view) => view.id === "builtin:providers",
        );
        assert(
          providers !== undefined,
          "default providers must be one built-in",
        );
        assertEquals(providers.enabled, true);
        assertEquals(providers.loaded, true);
        assertEquals(providers.contributes, ["providers"]);
        const cron = builtins.find((view) => view.id === "builtin:cron");
        assert(cron !== undefined, "cron must be one built-in plugin");
        assertEquals(cron.enabled, true);
        assertEquals(cron.loaded, true);
        assertEquals(cron.contributes, ["cron"]);
        const context = builtins.find(
          (view) => view.id === "builtin:context-files",
        );
        assert(
          context !== undefined,
          "context files must be one built-in plugin",
        );
        assertEquals(context.enabled, true);
        assertEquals(context.contributes, ["context"]);
        assert(
          builtins.every((view) => view.trusted),
          "a compiled-in capability is trusted by construction",
        );
        assert(
          builtins.every((view) => view.loaded === view.enabled),
          "a compiled-in capability's loaded state mirrors its enablement",
        );
        // Enablement follows the same settings/capability readers the Runtime
        // uses, so a capability this build does not turn on is reported off
        // rather than silently claimed as running.
        assert(
          builtins.some((view) => view.enabled),
          "the always-installed capabilities report enabled",
        );
        assertEquals(
          builtins.find((view) => view.id === "builtin:browser")?.enabled,
          false,
          "a session capability defaults off with no resident session",
        );
        assertEquals(
          discovered
            .filter((view) => view.source !== "builtin")
            .map((view) => [
              view.id,
              view.source,
              view.trusted,
              view.enabled,
              view.loaded,
            ]),
          [
            ["acme.untrusted", "project", false, true, false],
            ["acme.search", "global", true, true, false],
          ],
        );
        const search = discovered.find((view) => view.id === "acme.search");
        assertEquals(search?.contributes, ["tools", "hooks"]);
        assertEquals(search?.hooks, ["beforeToolCall"]);
        assertEquals(search?.reason, "");

        // Building a session's runtime opens the plugin door, so the trusted
        // package is reported loaded while the untrusted one is not.
        const session = await host.createSession({ workDir });
        await host.listSessionSkills({ sessionId: session.sessionId });
        const loaded = (await host.plugins?.()) ?? [];
        assertEquals(
          loaded
            .filter((view) => view.source !== "builtin")
            .map((view) => [view.id, view.loaded]),
          [
            ["acme.untrusted", false],
            ["acme.search", true],
          ],
        );

        // The management surface forwards the same projection, built-ins
        // included.
        const handler = createProductionCoreExtensionHandler(settings, {
          pluginProjection: async () => (await host.plugins?.()) ?? [],
        });
        const listed = (await handler(
          "manage.plugins.list",
          {},
          new AbortController().signal,
        )) as { available: boolean; plugins: Array<{ id: string }> };
        assertEquals(listed.available, true);
        assertEquals(
          listed.plugins
            .filter((plugin) => plugin.id.startsWith("acme."))
            .map((plugin) => plugin.id),
          ["acme.untrusted", "acme.search"],
        );
        assert(
          listed.plugins.some((plugin) => plugin.id.startsWith("builtin:")),
          "the management list must carry the built-in capabilities",
        );

        // Without a projection the method says so instead of claiming none.
        const bare = createProductionCoreExtensionHandler(settings);
        assertEquals(
          await bare("manage.plugins.list", {}, new AbortController().signal),
          { plugins: [], issues: [], available: false },
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("Core plugin management toggles, installs, and removes plugins", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-plugin-manage-",
    });
    const sourceDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-core-plugin-source-",
    });
    try {
      const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
      writePluginPackage(
        join(configDir, "plugins", "acme.search"),
        "acme.search",
        ["tools"],
        undefined,
      );
      trustPlugin("acme.search", "global");
      const settings = defaultSettings();
      settings.sessionDir = join(configDir, "sessions");
      const host = await createCoreRuntimeHost({
        source: SOURCE_TUI,
        workDir,
        settings,
        providerName: "",
        modelID: "",
        dependencies: createProductionCoreRuntimeDependencies(settings),
      });
      try {
        const handler = createProductionCoreExtensionHandler(settings, {
          pluginProjection: async () => (await host.plugins?.()) ?? [],
        });
        const signal = new AbortController().signal;

        const disabled = (await handler(
          "manage.plugins.set",
          { id: "acme.search", enabled: false },
          signal,
        )) as {
          plugins: Array<{ id: string; enabled: boolean; trusted: boolean }>;
        };
        const disabledRow = disabled.plugins.find(
          (entry) => entry.id === "acme.search",
        );
        assertEquals(disabledRow?.enabled, false);
        assertEquals(disabledRow?.trusted, true);
        assertEquals(loadGlobalSettingsSparse().plugins, [
          { id: "acme.search", enabled: false },
        ]);

        // Re-enabling removes the bare disable declaration and restores the row.
        const enabled = (await handler(
          "manage.plugins.set",
          { id: "acme.search", enabled: true },
          signal,
        )) as { plugins: Array<{ id: string; enabled: boolean }> };
        assertEquals(
          enabled.plugins.find((entry) => entry.id === "acme.search")?.enabled,
          true,
        );
        assertEquals(loadGlobalSettingsSparse().plugins, undefined);
        // Built-in capabilities are not toggleable through declarations.
        await assertRejects(
          () =>
            handler(
              "manage.plugins.set",
              { id: "builtin:core-tools", enabled: false },
              signal,
            ),
          Error,
          "built-in capability",
        );

        writePluginPackage(
          join(sourceDir, "acme.extra"),
          "acme.extra",
          ["tools", "hooks"],
          ["beforeToolCall"],
        );
        const installed = (await handler(
          "manage.plugins.install",
          { source: join(sourceDir, "acme.extra") },
          signal,
        )) as { installed: string; source: string; contributes: string[] };
        assertEquals(installed.installed, "acme.extra");
        assertEquals(installed.source, "directory");
        assertEquals(installed.contributes, ["tools", "hooks"]);
        assert(
          (await host.plugins?.())?.some(
            (entry) => entry.id === "acme.extra" && entry.trusted === true,
          ),
        );

        const removed = (await handler(
          "manage.plugins.remove",
          { id: "acme.extra" },
          signal,
        )) as { removed: string; removedPackage: boolean; wasTrusted: boolean };
        assertEquals(removed.removed, "acme.extra");
        assertEquals(removed.removedPackage, true);
        assertEquals(removed.wasTrusted, true);
        assert(
          !(await host.plugins?.())?.some(
            (entry) => entry.id === "acme.extra" && entry.enabled,
          ),
        );
      } finally {
        await host.close();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
      await nodeRuntime.remove(sourceDir, { recursive: true });
    }
  });
});

/** Writes one minimal plugin package directory. */
function writePluginPackage(
  dir: string,
  id: string,
  contributes: string[],
  hooks: string[] | undefined,
): void {
  nodeRuntime.mkdirSync(dir, { recursive: true });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: `@acme/${id}`,
        version: "1.0.0",
        type: "module",
        opensac: {
          id,
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes,
          ...(hooks === undefined ? {} : { hooks }),
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "plugin.ts"),
    ["export function register() {}", ""].join("\n"),
  );
}

test("Core session listings span workspaces and carry project metadata", async () => {
  const workDirA = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-multi-a-",
  });
  const workDirB = await nodeRuntime.makeTempDir({
    prefix: "opensac-core-multi-b-",
  });
  try {
    const settings = defaultSettings();
    const host = await createCoreRuntimeHost({
      source: SOURCE_ACP,
      workDir: workDirA,
      settings,
      providerName: "",
      modelID: "",
      dependencies: createProductionCoreRuntimeDependencies(settings),
    });
    try {
      const sessionA = await host.createSession({ workDir: workDirA });
      const sessionB = await host.createSession({ workDir: workDirB });
      const scoped = await host.listPersistedSessions({ workDir: workDirA });
      assert(scoped.some((entry) => entry.sessionId === sessionA.sessionId));
      assert(!scoped.some((entry) => entry.sessionId === sessionB.sessionId));
      const all = await host.listPersistedSessions({ all: true });
      assert(all.some((entry) => entry.sessionId === sessionA.sessionId));
      assert(all.some((entry) => entry.sessionId === sessionB.sessionId));
      const project = createProject(getSessionDir(settings), "Multi project");
      const updated = await host.setSessionMeta?.({
        sessionId: sessionA.sessionId,
        projectId: project.id,
        pinned: true,
      });
      assertEquals(updated?.projectId, project.id);
      assertEquals(updated?.pinned, true);
      const after = await host.listPersistedSessions({ all: true });
      const rowA = after.find(
        (entry) => entry.sessionId === sessionA.sessionId,
      );
      assertEquals(rowA?.projectId, project.id);
      assertEquals(rowA?.pinned, true);
      const cleared = await host.setSessionMeta?.({
        sessionId: sessionA.sessionId,
        projectId: null,
      });
      assertEquals(cleared?.projectId, null);
      assertEquals(cleared?.pinned, true);
      const final = await host.listPersistedSessions({ all: true });
      const finalRow = final.find(
        (entry) => entry.sessionId === sessionA.sessionId,
      );
      assertEquals(finalRow?.projectId, undefined);
    } finally {
      await host.close();
    }
  } finally {
    await nodeRuntime.remove(workDirA, { recursive: true });
    await nodeRuntime.remove(workDirB, { recursive: true });
    closeDatabases();
  }
});
