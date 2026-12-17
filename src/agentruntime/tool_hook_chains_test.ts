// Cross-entry contract tests for the shared tool-hook chains.
//
// Both Agent construction entry points (`SessionRuntime.BuildAgent` and
// `agentruntime.createAgentManager`) build their tool hooks from the builders
// in `tool_hook_chains.ts`. These tests pin the two properties the migration
// depends on: the kernel nodes (source policy, ownership fence) are always
// installed at KERNEL_RANK ahead of any adapter contribution, and the assembled
// chains behave exactly like the pairwise composition they replaced.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { composeBeforeToolCall } from "../agent/factory.ts";
import type {
  BeforeToolCallContext,
  BeforeToolExecuteContext,
  ToolCallBlockResult,
} from "../agent/mod.ts";
import { createMockProvider } from "../provider/mock.ts";
import { type Model } from "../provider/types.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { defaultSettings } from "../config/settings.ts";
import { closeDatabases } from "../session/root_db.ts";
import { runtimeConfigOfManagedAgent } from "../agent/manager.ts";
import { beforeToolCallForPolicy } from "./tool_policy.ts";
import {
  ExecutionPolicy,
  type RuntimeSource,
  SOURCE_FEISHU,
  SOURCE_TUI,
  SOURCE_WE_CHAT,
} from "./source.ts";
import {
  ADAPTER_BEFORE_CALL_NODE,
  ADAPTER_BEFORE_EXECUTE_NODE,
  buildBeforeToolCallChain,
  buildBeforeToolExecuteChain,
  buildManagerBeforeToolCallChain,
  isBlockingToolResult,
  KERNEL_FENCE_NODE,
  KERNEL_POLICY_NODE,
  KERNEL_SESSION_POLICY_NODE,
} from "./tool_hook_chains.ts";
import {
  type AgentManagerOptions,
  type AgentManagerRuntime,
  createAgentManager,
} from "./agent_manager.ts";

const HIGH_RISK = "rm -rf /";
const LOW_RISK = "ls -la";

function callCtx(command: string): BeforeToolCallContext {
  return {
    assistantMessage: {} as BeforeToolCallContext["assistantMessage"],
    toolCall: { name: "bash" } as BeforeToolCallContext["toolCall"],
    args: { command },
    context: null,
  };
}

function executeCtx(): BeforeToolExecuteContext {
  return {} as BeforeToolExecuteContext;
}

function forcedPolicy(): ExecutionPolicy {
  return new ExecutionPolicy({ source: SOURCE_WE_CHAT });
}

test("beforeToolCall chain: kernel policy node runs ahead of an adapter hook", () => {
  const order: string[] = [];
  const chain = buildBeforeToolCallChain(forcedPolicy(), () => {
    order.push("adapter");
    return undefined;
  });
  assert.deepEqual(chain.ids(), [KERNEL_POLICY_NODE, ADAPTER_BEFORE_CALL_NODE]);
  const hook = chain.compile(isBlockingToolResult);
  const blocked = hook(callCtx(HIGH_RISK));
  assert.equal(blocked?.block, true);
  assert.equal(
    order.length,
    0,
    "the adapter must not run after a kernel block",
  );
  assert.equal(hook(callCtx(LOW_RISK)), undefined);
  assert.deepEqual(order, ["adapter"]);
});

test("beforeToolCall chain allows when no policy forces and no hook contributes", () => {
  const chain = buildBeforeToolCallChain(
    new ExecutionPolicy({ source: SOURCE_TUI }),
  );
  assert.equal(chain.isEmpty, true);
  assert.equal(
    chain.compile(isBlockingToolResult)(callCtx(HIGH_RISK)),
    undefined,
  );
});

test("manager chain keeps the session policy ahead of the manager policy", () => {
  const sessionPolicy = forcedPolicy();
  const managerPolicy = new ExecutionPolicy({ source: SOURCE_FEISHU });
  const chain = buildManagerBeforeToolCallChain(sessionPolicy, managerPolicy);
  assert.deepEqual(chain.ids(), [
    KERNEL_SESSION_POLICY_NODE,
    KERNEL_POLICY_NODE,
  ]);
  // Parity with the composition this chain replaced: the session-resolved
  // policy runs first, the manager-level policy second.
  const composed = composeBeforeToolCall(
    beforeToolCallForPolicy(sessionPolicy, undefined) ?? undefined,
    beforeToolCallForPolicy(managerPolicy, undefined) ?? undefined,
  );
  const chained = chain.compile(isBlockingToolResult);
  assert.deepEqual(chained(callCtx(HIGH_RISK)), composed?.(callCtx(HIGH_RISK)));
  assert.deepEqual(chained(callCtx(LOW_RISK)), composed?.(callCtx(LOW_RISK)));
});

test("beforeToolCall chain with one forced policy matches the single-hook path", () => {
  const policy = forcedPolicy();
  const chained = buildManagerBeforeToolCallChain(
    policy,
    new ExecutionPolicy(),
  ).compile(isBlockingToolResult);
  const direct = beforeToolCallForPolicy(policy, undefined);
  assert.deepEqual(chained(callCtx(HIGH_RISK)), direct?.(callCtx(HIGH_RISK)));
  assert.deepEqual(chained(callCtx(LOW_RISK)), direct?.(callCtx(LOW_RISK)));
});

test("beforeToolExecute chain always installs the ownership fence first", () => {
  const chain = buildBeforeToolExecuteChain(null);
  assert.deepEqual(chain.ids(), [KERNEL_FENCE_NODE]);
  const order: string[] = [];
  const withAdapter = buildBeforeToolExecuteChain(null, () => {
    order.push("adapter");
    return undefined;
  });
  assert.deepEqual(withAdapter.ids(), [
    KERNEL_FENCE_NODE,
    ADAPTER_BEFORE_EXECUTE_NODE,
  ]);
  // A manager-less runtime is unfenced, so the adapter still runs.
  assert.equal(
    withAdapter.compile(isBlockingToolResult)(executeCtx()),
    undefined,
  );
  assert.deepEqual(order, ["adapter"]);
});

test("both construction entry points share one gate (kernel ids by construction)", () => {
  // SessionRuntime.BuildAgent installs the policy gate plus its adapter hook;
  // createAgentManager installs the session policy plus the manager policy.
  // Both come from the same builders, so the kernel node identity and rank are
  // identical on both paths.
  const buildAgentChain = buildBeforeToolCallChain(
    forcedPolicy(),
    () => undefined,
  );
  const managerChain = buildManagerBeforeToolCallChain(
    forcedPolicy(),
    forcedPolicy(),
  );
  assert.ok(buildAgentChain.ids().includes(KERNEL_POLICY_NODE));
  assert.ok(managerChain.ids().includes(KERNEL_SESSION_POLICY_NODE));
  assert.ok(managerChain.ids().includes(KERNEL_POLICY_NODE));
  assert.equal(
    buildBeforeToolExecuteChain(null).ids()[0],
    KERNEL_FENCE_NODE,
    "the fence is the first beforeToolExecute node on both paths",
  );
});

function stubRuntime(source: RuntimeSource): AgentManagerRuntime {
  return {
    id: "s",
    manager: undefined,
    execution: undefined,
    entrySource: source,
    sandboxMgr: undefined,
    extraContext: "",
    ruleContent: "",
    skillsMgr: undefined,
    resolvedExecutionPolicy: () => new ExecutionPolicy({ source }),
    expertState: () => ({ binding: null, mailbox: null }),
  };
}

interface ManagerFixture {
  opts: AgentManagerOptions;
  workDir: string;
}

function managerFixture(source: RuntimeSource): ManagerFixture {
  const workDir = nodeRuntime.makeTempDirSync({ prefix: "opensac-hook-work-" });
  const sessionDir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-hook-sess-",
  });
  const settings = defaultSettings();
  settings.sessionDir = sessionDir;
  const models: Model[] = [
    {
      id: "model",
      name: "Model",
      provider: "test-provider",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    },
  ];
  return {
    workDir,
    opts: {
      runtime: stubRuntime(source),
      provider: createMockProvider("test-provider", models, []),
      model: models[0],
      settings,
      workflowsEnabled: false,
      multiAgentEnabled: false,
      delegateEnabled: false,
    },
  };
}

function hookOfManagedAgent(
  opts: AgentManagerOptions,
  workDir: string,
): (ctx: BeforeToolCallContext) => ToolCallBlockResult | undefined {
  const manager = createAgentManager(opts);
  const agent = manager.create({ id: "lead", workDir });
  const cfg = runtimeConfigOfManagedAgent(agent);
  if (cfg?.beforeToolCall === undefined) {
    throw new Error("managed agent has no beforeToolCall hook");
  }
  return cfg.beforeToolCall;
}

test("createAgentManager installs the kernel policy gate for a forced source", () => {
  const fixture = managerFixture(SOURCE_WE_CHAT);
  try {
    const hook = hookOfManagedAgent(fixture.opts, fixture.workDir);
    const blocked = hook(callCtx(HIGH_RISK));
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /high risk bash/);
    assert.equal(hook(callCtx(LOW_RISK)), undefined);
  } finally {
    closeDatabases();
  }
});

test("createAgentManager allows high-risk bash when no source forces policy", () => {
  const fixture = managerFixture(SOURCE_TUI);
  try {
    const hook = hookOfManagedAgent(fixture.opts, fixture.workDir);
    assert.equal(hook(callCtx(HIGH_RISK)), undefined);
  } finally {
    closeDatabases();
  }
});
