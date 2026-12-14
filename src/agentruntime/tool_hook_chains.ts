// The one assembly point for the Runtime-owned tool-hook chains. Both Agent
// construction entry points (`SessionRuntime.BuildAgent` and
// `agentruntime.createAgentManager`) build their `beforeToolCall` /
// `beforeToolExecute` hooks here, so the two paths share one gate instead of
// each composing its own hook functions.
//
// Ordering is the contract: the non-overridable source policy and the
// ownership fence are kernel nodes at KERNEL_RANK, adapter/plugin
// contributions pin to CONTRIBUTED_RANK and can never be reordered ahead of
// them. `agent_manager.ts` additionally resolves a per-session policy; it is
// also a kernel node and keeps running before the manager-level policy, which
// preserves the previous `composeBeforeToolCall(sessionHook, managerHook)`
// order exactly.

import {
  type BeforeToolCallContext,
  type BeforeToolExecuteContext,
  type ToolCallBlockResult,
} from "../agent/mod.ts";
import {
  CONTRIBUTED_RANK,
  HookChain,
  type HookNode,
  KERNEL_RANK,
} from "./hook_chain.ts";
import type { ExecutionPolicy } from "./source.ts";
import { beforeToolCallForPolicy } from "./tool_policy.ts";
import {
  beforeToolExecuteForRuntime,
  type ToolFenceRuntime,
} from "./tool_fence.ts";

/** Blocking predicate shared by both tool hook chains. */
export function isBlockingToolResult(res: ToolCallBlockResult): boolean {
  return res.block === true;
}

/** Node id of the non-overridable source policy (kernel rank). */
export const KERNEL_POLICY_NODE = "kernel:source-policy";
/** Node id of the per-session source policy in the AgentManager path. */
export const KERNEL_SESSION_POLICY_NODE = "kernel:source-policy:session";
/** Node id of the Runtime ownership fence (kernel rank). */
export const KERNEL_FENCE_NODE = "kernel:ownership-fence";
/** Node id of an adapter's `beforeToolCall` contribution. */
export const ADAPTER_BEFORE_CALL_NODE = "adapter:before-tool-call";
/** Node id of an adapter's `beforeToolExecute` contribution. */
export const ADAPTER_BEFORE_EXECUTE_NODE = "adapter:before-tool-execute";

/**
 * Appends contributed nodes (adapter hooks first, then plugin nodes) at
 * CONTRIBUTED_RANK. Every contributed node runs after every kernel node by
 * construction, so a contribution can only tighten a decision.
 */
function withContributed<Ctx, Res>(
  chain: HookChain<Ctx, Res>,
  contributed: readonly HookNode<never, unknown>[] | undefined,
): HookChain<Ctx, Res> {
  let out = chain;
  for (const node of contributed ?? []) {
    out = out.with(node as unknown as HookNode<Ctx, Res>);
  }
  return out;
}

/**
 * Assembles the `beforeToolCall` chain: the non-overridable source policy at
 * KERNEL_RANK, then any adapter hook and contributed nodes at CONTRIBUTED_RANK.
 * The chain is empty (compiles to a pure-allow function) when no node would
 * run, matching the previous `beforeToolCallForPolicy` null at the call site.
 */
export function buildBeforeToolCallChain(
  policy: ExecutionPolicy,
  adapterHook?: (ctx: BeforeToolCallContext) => ToolCallBlockResult | undefined,
  contributed?: readonly HookNode<never, unknown>[],
): HookChain<BeforeToolCallContext, ToolCallBlockResult> {
  let chain = HookChain.empty<BeforeToolCallContext, ToolCallBlockResult>();
  // Reuse the policy resolver as-is (no logic duplication): it already returns
  // null when nothing is forced, so only install its hook as a kernel node
  // when it is present.
  const policyHook = beforeToolCallForPolicy(policy, undefined);
  if (policyHook !== null) {
    chain = chain.with({
      id: KERNEL_POLICY_NODE,
      rank: KERNEL_RANK,
      run: policyHook,
    });
  }
  if (adapterHook !== undefined) {
    chain = chain.with({
      id: ADAPTER_BEFORE_CALL_NODE,
      rank: CONTRIBUTED_RANK,
      run: adapterHook,
    });
  }
  return withContributed(chain, contributed);
}

/**
 * Assembles the AgentManager `beforeToolCall` chain. The per-session policy is
 * resolved from the bound session's own source and runs first (kernel, order
 * 0); the manager-level policy resolved for the whole runtime runs second
 * (kernel, order 1). Both are non-overridable, and their order reproduces the
 * previous pairwise composition exactly.
 */
export function buildManagerBeforeToolCallChain(
  sessionPolicy: ExecutionPolicy,
  managerPolicy: ExecutionPolicy,
  contributed?: readonly HookNode<never, unknown>[],
): HookChain<BeforeToolCallContext, ToolCallBlockResult> {
  let chain = HookChain.empty<BeforeToolCallContext, ToolCallBlockResult>();
  const sessionHook = beforeToolCallForPolicy(sessionPolicy, undefined);
  if (sessionHook !== null) {
    chain = chain.with({
      id: KERNEL_SESSION_POLICY_NODE,
      rank: KERNEL_RANK,
      order: 0,
      run: sessionHook,
    });
  }
  const managerHook = beforeToolCallForPolicy(managerPolicy, undefined);
  if (managerHook !== null) {
    chain = chain.with({
      id: KERNEL_POLICY_NODE,
      rank: KERNEL_RANK,
      order: 1,
      run: managerHook,
    });
  }
  return withContributed(chain, contributed);
}

/**
 * Assembles the `beforeToolExecute` chain: the Runtime ownership fence at
 * KERNEL_RANK (it always runs first and survives every release), then any
 * adapter hook at CONTRIBUTED_RANK.
 */
export function buildBeforeToolExecuteChain(
  runtime: ToolFenceRuntime | null | undefined,
  adapterHook?: (
    ctx: BeforeToolExecuteContext,
  ) => ToolCallBlockResult | undefined,
  contributed?: readonly HookNode<never, unknown>[],
): HookChain<BeforeToolExecuteContext, ToolCallBlockResult> {
  let chain = HookChain.empty<BeforeToolExecuteContext, ToolCallBlockResult>();
  chain = chain.with({
    id: KERNEL_FENCE_NODE,
    rank: KERNEL_RANK,
    run: beforeToolExecuteForRuntime(runtime),
  });
  if (adapterHook !== undefined) {
    chain = chain.with({
      id: ADAPTER_BEFORE_EXECUTE_NODE,
      rank: CONTRIBUTED_RANK,
      run: adapterHook,
    });
  }
  return withContributed(chain, contributed);
}
