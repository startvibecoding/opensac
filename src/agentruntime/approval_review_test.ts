import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import * as path from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  type ChatParams,
  createUserMessage,
  type Model,
  type Provider,
  streamDone,
  streamStart,
  streamTextDelta,
  streamToolCall,
  type StreamEvent,
  type ToolDefinition,
} from "../provider/mod.ts";
import { createManager } from "../session/manager.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { createRegistry, type ToolContext } from "../tools/tool.ts";
import { defaultSettings } from "../config/settings.ts";
import { attachSessionResources } from "./attach.ts";
import {
  EVENT_RUN_FINISHED,
  EVENT_TOOL_APPROVAL_REQUEST,
  taskStatusIsSuccessful,
} from "./events.ts";
import {
  ApprovalReviewTool,
  approvalReviewToolName,
  prepareApprovalReview,
  runApprovalReview,
  withApprovalTarget,
} from "./approval_review.ts";
import {
  approvalReviewDecision,
  type ApprovalReviewAudit,
} from "../agent/agent_approval.ts";
import type { Agent } from "../agent/agent.ts";
import { DecisionService } from "./decision.ts";
import { DECISION_APPROVAL } from "./decision.ts";
import { MODE_AGENT } from "./source.ts";
import { SOURCE_CLI } from "./source.ts";
import { test } from "#testing";

function testModel(overrides: Partial<Model> = {}): Model {
  return {
    id: "generic-model",
    name: "Generic Model",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
    ...overrides,
  };
}

class ScriptedProvider implements Provider {
  readonly modelList: Model[];
  readonly responses: StreamEvent[][];
  readonly params: ChatParams[] = [];

  constructor(models: Model[], responses: StreamEvent[][]) {
    this.modelList = models;
    this.responses = responses;
  }

  async *chat(params: ChatParams): AsyncIterable<StreamEvent> {
    const index = this.params.length;
    this.params.push(params);
    const events = this.responses[index] ?? [
      { type: streamStart },
      { type: streamDone, stopReason: "stop" },
    ];
    for (const event of events) {
      if (params.abort?.aborted) return;
      yield event;
    }
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "scripted";
  }

  models(): Model[] {
    return this.modelList;
  }

  getModel(_id: string): Model | undefined {
    return this.modelList[0];
  }
}

async function fixture() {
  const workDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-review-work-",
  });
  const root = nodeRuntime.makeTempDirSync({ prefix: "opensac-review-root-" });
  const manager = createManager(workDir, root);
  manager.init();
  const registry = createRegistry(workDir, createNoneSandbox());
  registry.registerDefaults();
  const runtime = await attachSessionResources({
    source: SOURCE_CLI,
    workDir,
    manager,
    registry,
  });
  runtime.setDecisions(new DecisionService());
  return { manager, registry, runtime, workDir };
}

function reviewCall(args: Record<string, unknown>): StreamEvent[] {
  return [
    { type: streamStart },
    {
      type: streamToolCall,
      toolCall: {
        id: "review-call",
        name: approvalReviewToolName,
        arguments: JSON.stringify(args),
      },
    },
    { type: streamDone, stopReason: "toolUse" },
  ];
}

/**
 * Test harness mirroring the adapter-owned background AI review path: reserve
 * the decision, start the shared review runner, resolve the decision with its
 * audit, and answer the Agent's emitted approval event.
 */
async function* runWithBackgroundReview(
  runtime: Awaited<ReturnType<typeof fixture>>["runtime"],
  agent: Agent,
  stream: AsyncIterable<import("./events.ts").Event>,
): AsyncIterable<import("./events.ts").Event> {
  for await (const event of stream) {
    if (
      event.type === EVENT_TOOL_APPROVAL_REQUEST &&
      event.approvalId !== undefined
    ) {
      const requestId = event.approvalId;
      const toolName = event.approvalTool ?? "";
      const args = event.approvalArgs ?? {};
      const decisions = runtime.decisions;
      if (decisions !== null && agent.aiReviewEnabled()) {
        const target = withApprovalTarget(
          {
            id: requestId,
            runId: "review-harness-run",
            sessionId: runtime.id,
            kind: DECISION_APPROVAL,
          },
          event.toolCallId ?? "",
          toolName,
          args,
        ).target;
        decisions.register({
          id: requestId,
          runId: "review-harness-run",
          sessionId: runtime.id,
          kind: DECISION_APPROVAL,
          target,
        });
        const prepare = prepareApprovalReview(
          runtime,
          agent,
          requestId,
          event.toolCallId ?? "",
          toolName,
          args,
        );
        if (prepare === null) {
          decisions.resolve({
            id: requestId,
            kind: DECISION_APPROVAL,
            status: "resolved",
            value: "deny_once",
          });
          agent.handleApprovalResponse(requestId, false);
        } else {
          const review = await prepare();
          const decision = approvalReviewDecision(review);
          const approved = decision.decided && decision.approved;
          if (review.audit !== undefined && decision.decided) {
            decisions.resolve({
              id: requestId,
              kind: DECISION_APPROVAL,
              status: "resolved",
              value: approved ? "approve_once" : "deny_once",
              review: review.audit,
            });
          } else {
            decisions.resolve({
              id: requestId,
              kind: DECISION_APPROVAL,
              status: "resolved",
              value: "deny_once",
            });
          }
          agent.handleApprovalResponse(requestId, approved);
        }
      } else {
        agent.handleApprovalResponse(requestId, false);
      }
    }
    yield event;
  }
}

test("ApprovalReviewTool accepts one valid verdict and rejects duplicates", () => {
  const tool = new ApprovalReviewTool();
  const ctx: ToolContext = {};
  assertThrows(() =>
    tool.execute(ctx, {
      verdict: "allow",
      reasonCode: "outside_intent",
      summary: "mismatch",
    }),
  );
  assertThrows(() =>
    tool.execute(ctx, {
      verdict: "deny",
      reasonCode: "within_intent",
      summary: "mismatch",
    }),
  );
  assertThrows(() =>
    tool.execute(ctx, {
      verdict: "ask_user",
      reasonCode: "unclear_scope",
      summary: "old verdict",
    }),
  );
  assertThrows(() =>
    tool.execute(ctx, {
      verdict: "allow",
      reasonCode: "within_intent",
      summary: "ok",
      extra: true,
    }),
  );
  tool.execute(ctx, {
    verdict: "allow",
    reasonCode: "within_intent",
    summary: "needed for the task",
  });
  assertEquals(tool.result?.verdict, "allow");
  assertThrows(() =>
    tool.execute(ctx, {
      verdict: "allow",
      reasonCode: "within_intent",
      summary: "again",
    }),
  );
});

test("runApprovalReview uses only the submission tool and records an audit", async () => {
  const { runtime } = await fixture();
  const model = testModel();
  const provider = new ScriptedProvider(
    [model],
    [
      reviewCall({
        verdict: "allow",
        reasonCode: "within_intent",
        summary: "matches the requested fix",
      }),
    ],
  );
  const review = await runApprovalReview(runtime, {
    provider,
    providerName: "scripted",
    model,
    settings: defaultSettings(),
    request: {
      tool: "bash",
      operation: "go test ./...",
      workDir: "/tmp/project",
      intent: "fix the tests",
    },
    scope: "bash_once",
  });
  assertEquals(review.verdict, "allow");
  assertEquals(review.reasonCode, "within_intent");
  assertEquals(review.audit?.reviewer, "approval-review");
  assertEquals(review.audit?.scope, "bash_once");
  assertEquals(review.audit?.model, model.id);
  assertEquals(provider.params.length, 1);
  const tools = provider.params[0].tools ?? [];
  assertEquals(
    tools.map((t: ToolDefinition) => t.name),
    [approvalReviewToolName],
  );
  assert(provider.params[0].messages.length === 1);
});

test("runApprovalReview fails closed when the reviewer does not submit", async () => {
  const { runtime } = await fixture();
  const model = testModel();
  const provider = new ScriptedProvider(
    [model],
    [
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "allow" },
        { type: streamDone, stopReason: "stop" },
      ],
    ],
  );
  const review = await runApprovalReview(runtime, {
    provider,
    providerName: "scripted",
    model,
    settings: defaultSettings(),
    request: {
      tool: "bash",
      operation: "go test ./...",
      intent: "fix the tests",
    },
    scope: "bash_once",
  });
  assertEquals(review.verdict, "deny");
  assertEquals(review.reasonCode, "review_failed");
});

test("Agent mode AI review approves a scoped write through a transient reviewer", async () => {
  const { runtime, workDir } = await fixture();
  const model = testModel();
  const settings = defaultSettings();
  settings.approval = {
    ...(settings.approval ?? {}),
    aiAutoReview: true,
    confirmBeforeWrite: true,
  };
  const provider = new ScriptedProvider(
    [model],
    [
      [
        { type: streamStart },
        {
          type: streamToolCall,
          toolCall: {
            id: "write-call",
            name: "write",
            arguments: JSON.stringify({
              path: "note.txt",
              content: "hello",
            }),
          },
        },
        { type: streamDone, stopReason: "toolUse" },
      ],
      reviewCall({
        verdict: "allow",
        reasonCode: "within_intent",
        summary: "user asked to create the note",
      }),
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "done" },
        { type: streamDone, stopReason: "stop" },
      ],
    ],
  );
  const agent = runtime.buildAgent({
    provider,
    providerName: "scripted",
    model,
    settings,
    mode: MODE_AGENT,
    allow: {},
  });
  let terminal = false;
  for await (const event of runWithBackgroundReview(
    runtime,
    agent,
    agent.runWithUserMessage(createUserMessage("create note.txt")),
  )) {
    if (event.type === EVENT_RUN_FINISHED) {
      terminal = true;
      assert(taskStatusIsSuccessful(event.status ?? ""));
    }
  }
  assert(terminal);
  assertEquals(provider.params.length, 3);
  // The reviewer turn exposes exactly one private tool and no main history.
  const reviewParams = provider.params[1];
  assertEquals(
    (reviewParams.tools ?? []).map((t) => t.name),
    [approvalReviewToolName],
  );
  assertEquals(reviewParams.messages.length, 1);
  const written = nodeRuntime.readTextFileSync(path.join(workDir, "note.txt"));
  assertEquals(written, "hello");
});

test("Agent mode AI review denial does not execute the write", async () => {
  const { runtime, workDir } = await fixture();
  const model = testModel();
  const settings = defaultSettings();
  settings.approval = {
    ...(settings.approval ?? {}),
    aiAutoReview: true,
    confirmBeforeWrite: true,
  };
  const provider = new ScriptedProvider(
    [model],
    [
      [
        { type: streamStart },
        {
          type: streamToolCall,
          toolCall: {
            id: "write-call",
            name: "write",
            arguments: JSON.stringify({
              path: "blocked.txt",
              content: "no",
            }),
          },
        },
        { type: streamDone, stopReason: "toolUse" },
      ],
      reviewCall({
        verdict: "deny",
        reasonCode: "outside_intent",
        summary: "not requested",
      }),
      [
        { type: streamStart },
        { type: streamTextDelta, textDelta: "denied" },
        { type: streamDone, stopReason: "stop" },
      ],
    ],
  );
  const agent = runtime.buildAgent({
    provider,
    providerName: "scripted",
    model,
    settings,
    mode: MODE_AGENT,
    allow: {},
  });
  for await (const _event of runWithBackgroundReview(
    runtime,
    agent,
    agent.runWithUserMessage(createUserMessage("do not write anything")),
  )) {
    // Drain the run.
  }
  let exists = true;
  try {
    nodeRuntime.statSync(path.join(workDir, "blocked.txt"));
  } catch {
    exists = false;
  }
  assertEquals(exists, false);
});

test("background AI approval review uses submitted and recovered user intent", async () => {
  for (const scenario of [
    { name: "submitted", call: 1 },
    { name: "missing", call: 0 },
    { name: "recovered", call: 1 },
  ] as const) {
    const { runtime, workDir } = await fixture();
    const model = testModel();
    const settings = defaultSettings();
    settings.approval = {
      ...(settings.approval ?? {}),
      aiAutoReview: true,
      confirmBeforeWrite: true,
    };
    const provider = new ScriptedProvider(
      [model],
      [
        reviewCall({
          verdict: "deny",
          reasonCode: "outside_intent",
          summary: "not requested",
        }),
      ],
    );
    const agent = runtime.buildAgent({
      provider,
      providerName: "scripted",
      model,
      settings,
      mode: MODE_AGENT,
      allow: {},
    });
    if (scenario.name === "submitted") {
      agent.buildBackgroundChatParams(
        "turn-1",
        createUserMessage("create note.txt"),
      );
    } else if (scenario.name === "recovered") {
      agent.loadHistoryMessages([createUserMessage("create note.txt")]);
      agent.buildBackgroundContinuationParams("turn-next");
    } else {
      agent.buildBackgroundContinuationParams("turn-next");
    }
    for await (const _event of runWithBackgroundReview(
      runtime,
      agent,
      agent.executeBackgroundToolCall(
        undefined,
        {
          id: "write-call",
          name: "write",
          arguments: JSON.stringify({ path: "note.txt", content: "hello" }),
        },
        "turn-1",
      ),
    )) {
      // Drain the tool execution.
    }
    assertEquals(
      provider.params.length,
      scenario.call,
      `${scenario.name}: unexpected reviewer calls`,
    );
    let exists = true;
    try {
      nodeRuntime.statSync(path.join(workDir, "note.txt"));
    } catch {
      exists = false;
    }
    assertEquals(exists, false, `${scenario.name}: write was not denied`);
  }
});

test("runApprovalReview classifies cancellation as a review failure", async () => {
  const { runtime } = await fixture();
  const model = testModel();
  const provider = new ScriptedProvider(
    [model],
    [
      reviewCall({
        verdict: "allow",
        reasonCode: "within_intent",
        summary: "allowed",
      }),
    ],
  );
  const controller = new AbortController();
  controller.abort();
  const review = await runApprovalReview(runtime, {
    provider,
    providerName: "scripted",
    model,
    settings: defaultSettings(),
    request: {
      tool: "bash",
      operation: "go test ./...",
      intent: "fix the tests",
    },
    scope: "bash_once",
    signal: controller.signal,
  });
  assertEquals(review.verdict, "deny");
  assertEquals(review.reasonCode, "review_failed");
});

test("DecisionService take-over revokes an in-flight review", () => {
  const service = new DecisionService();
  service.register({
    id: "approval-1",
    runId: "run-1",
    kind: DECISION_APPROVAL,
    target: {
      callId: "call-1",
      operation: "bash",
      scope: "bash_once",
      deadline: new Date(Date.now() + 10_000),
    },
  });
  let canceled = false;
  const active = service.reserveApprovalReview("approval-1", () => {
    canceled = true;
  });
  assert(active !== null);
  assert(active!(true));
  assert(service.takeOverApprovalReview("approval-1"));
  assert(canceled);
  assert(service.wasTakenOverApprovalReview("approval-1"));
  assertEquals(service.takeOverApprovalReview("approval-1"), false);
  assertEquals(active!(true), false);
  const audit: ApprovalReviewAudit = {
    reviewer: "approval-review",
    model: "test-model",
    verdict: "allow",
    reasonCode: "within_intent",
    scope: "bash_once",
    toolCallId: "call-1",
    operation: "bash",
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
  };
  assertEquals(active!(false, audit), false);
  assertThrows(() =>
    service.resolveWith({
      id: "approval-1",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "approve_once",
      review: audit,
    }),
  );
  let attempt: ApprovalReviewAudit | undefined;
  service.resolveWith(
    {
      id: "approval-1",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "deny_once",
    },
    () => {
      attempt = service.reviewAttempt("approval-1");
    },
  );
  assertEquals(attempt?.reasonCode, "manual_takeover");
  assertEquals(attempt?.scope, "bash_once");
  assertEquals(attempt?.toolCallId, "call-1");
});

test("DecisionService reserves exactly one review and rejects stale verdicts", () => {
  const service = new DecisionService();
  const request = {
    id: "approval-1",
    runId: "run-1",
    kind: DECISION_APPROVAL,
    target: {
      callId: "call-1",
      operation: "bash",
      scope: "bash_once",
      deadline: new Date(Date.now() + 10_000),
    },
  };
  service.register(request);
  let cancelled = 0;
  const active = service.reserveApprovalReview("approval-1", () => {
    cancelled += 1;
  });
  assert(active !== null);
  assert(service.reserveApprovalReview("approval-1", () => {}) === null);
  assert(active!(true));
  assert(!active!(true));
  const audit: ApprovalReviewAudit = {
    reviewer: "approval-review",
    model: "test-model",
    verdict: "allow",
    reasonCode: "within_intent",
    scope: "bash_once",
    toolCallId: "call-1",
    operation: "bash",
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
  };
  assert(active!(false, audit));
  assert(!active!(false, audit));
  let attempt: ApprovalReviewAudit | undefined;
  // A manual resolution stops the reviewer and records why the review was
  // superseded; a late AI verdict can no longer resolve the decision.
  service.bind("approval-1", () => {
    assert(cancelled === 1);
    assert(!active!(false));
  });
  assertThrows(() =>
    service.resolveWith({
      id: "approval-1",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "allow-once",
      review: { ...audit, verdict: "deny", reasonCode: "outside_intent" },
    }),
  );
  service.resolveWith(
    {
      id: "approval-1",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "deny_once",
    },
    () => {
      attempt = service.reviewAttempt("approval-1");
    },
  );
  assertEquals(attempt?.reasonCode, "manual_takeover");
  assertEquals(active!(false, audit), false);
});

test("DecisionService accepts only the matching request's issued review", () => {
  const service = new DecisionService();
  for (const id of ["first", "second"]) {
    service.register({
      id,
      runId: "run-1",
      kind: DECISION_APPROVAL,
      target: {
        callId: `call-${id}`,
        operation: "bash",
        scope: "bash_once",
        deadline: new Date(Date.now() + 10_000),
      },
    });
  }
  const active = service.reserveApprovalReview("first", () => {});
  assert(active !== null);
  assert(active!(true));
  const audit: ApprovalReviewAudit = {
    reviewer: "approval-review",
    model: "test-model",
    verdict: "allow",
    reasonCode: "within_intent",
    scope: "bash_once",
    toolCallId: "call-first",
    operation: "bash",
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
  };
  assert(active!(false, audit));
  assertThrows(() =>
    service.resolveWith({
      id: "second",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "approve_once",
      review: audit,
    }),
  );
  for (const value of [
    "deny_once",
    "false",
    "reject-once",
    "approve_always",
    "",
  ]) {
    assertThrows(() =>
      service.resolveWith({
        id: "first",
        kind: DECISION_APPROVAL,
        status: "resolved",
        value,
        review: audit,
      }),
    );
  }
  assertThrows(() =>
    service.resolveWith({
      id: "first",
      kind: DECISION_APPROVAL,
      status: "resolved",
      value: "approve_once",
      review: { ...audit, scope: "permanent" },
    }),
  );
  const resolved = service.resolveWith({
    id: "first",
    kind: DECISION_APPROVAL,
    status: "resolved",
    value: "approve_once",
    review: audit,
  });
  assertEquals(resolved.id, "first");
});

test("DecisionService rejects a review reservation after the deadline", () => {
  const service = new DecisionService();
  service.register({
    id: "approval-1",
    runId: "run-1",
    kind: DECISION_APPROVAL,
    target: {
      callId: "call-1",
      operation: "bash",
      scope: "bash_once",
      deadline: new Date(Date.now() - 1_000),
    },
  });
  assert(service.reserveApprovalReview("approval-1", () => {}) === null);
});
