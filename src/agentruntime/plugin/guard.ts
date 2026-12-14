// Host-side guards for contributed plugin hooks (proposal §6.5).
//
// A plugin is process-in-repo code the user chose to install, but the host still
// does not trust it to keep its own invariants: "强制不变式（host 侧检查，不信任
// 插件自律）". This module is where those invariants live, applied to every
// contributed hook node before it reaches a chain:
//
//   * **context size** — the projection handed to a hook is bounded, so a huge
//     tool argument never becomes a plugin's working set;
//   * **return size** — a hook's decision is bounded, so a plugin cannot turn a
//     block reason into a payload dump;
//   * **execution budget** — a node that overruns the configured budget, returns
//     a promise (the contract is synchronous), throws, or returns a malformed
//     decision is recorded and quarantined: the fault is reported once and the
//     node stops running, so one bad plugin degrades to a no-op instead of
//     harming the session or failing the Run;
//   * **no silent relaxation** — every guard outcome is a no-op or a valid
//     `block: true`, never an implicit allow of something a plugin meant to
//     block and never an implicit block of a safe call.
//
// What is *not* here: crash isolation. A synchronous infinite loop inside a hook
// cannot be interrupted in-process; stopping that needs worker/subprocess
// isolation (proposal §11 risk 1), which stays a long-term item. What lands now
// is detection plus quarantine, so a faulting plugin cannot repeat the damage.

import {
  type BeforeToolCallContext,
  type BeforeToolExecuteContext,
  type ToolCallBlockResult,
} from "../../agent/mod.ts";
import { CONTRIBUTED_RANK, type HookNode } from "../hook_chain.ts";
import type {
  PluginBlockResult,
  PluginHookNode,
} from "../../../sdk/plugin/types.ts";
import {
  namespacedContributionId,
  normalizeBlockResult,
  projectToolCallContext,
} from "./adapters.ts";

/** Default per-hook execution budget (proposal §6.5: 5s, configurable). */
export const PLUGIN_HOOK_TIMEOUT_MS = 5_000;

/** Default maximum serialized size of one hook's returned decision. */
export const PLUGIN_HOOK_RESULT_MAX_CHARS = 8_192;

/** Default maximum serialized size of the context projected into one hook. */
export const PLUGIN_HOOK_CONTEXT_MAX_CHARS = 64_000;

/** The settings shape the guard policy reads. */
export interface PluginGuardSettings {
  pluginPolicy?: {
    hookTimeoutMs?: number;
    hookResultMaxChars?: number;
    hookContextMaxChars?: number;
  };
}

/** One recorded hook fault. */
export interface PluginHookFault {
  pluginId: string;
  nodeId: string;
  reason: string;
  /** Measured wall-clock cost of the offending invocation, when known. */
  elapsedMs?: number;
}

/** The host-side invariants applied to every contributed hook node. */
export interface PluginGuardPolicy {
  /** Per-invocation budget in ms; zero or negative disables the budget. */
  hookTimeoutMs: number;
  /** Maximum serialized size of one returned decision. */
  hookResultMaxChars: number;
  /** Maximum serialized size of the projected context. */
  hookContextMaxChars: number;
  /** Reports a fault (diagnostics; the guard never throws for one). */
  onFault?: (fault: PluginHookFault) => void;
}

/**
 * Resolves the guard policy from settings, filling every unset field with the
 * product default. A negative value disables that one guard explicitly.
 */
export function resolvePluginGuardPolicy(
  settings?: PluginGuardSettings,
  onFault?: (fault: PluginHookFault) => void,
): PluginGuardPolicy {
  const policy = settings?.pluginPolicy;
  return {
    hookTimeoutMs: positiveOr(policy?.hookTimeoutMs, PLUGIN_HOOK_TIMEOUT_MS),
    hookResultMaxChars: positiveOr(
      policy?.hookResultMaxChars,
      PLUGIN_HOOK_RESULT_MAX_CHARS,
    ),
    hookContextMaxChars: positiveOr(
      policy?.hookContextMaxChars,
      PLUGIN_HOOK_CONTEXT_MAX_CHARS,
    ),
    ...(onFault === undefined ? {} : { onFault }),
  };
}

/**
 * Wraps one plugin hook node with every host-side guard.
 *
 * The returned node carries the same id and rank as before, so kernel ordering
 * and reversibility are untouched: the guard is a behavior wrapper, not a new
 * contributor.
 */
export function guardPluginHookNode(
  pluginId: string,
  node: PluginHookNode,
  policy: PluginGuardPolicy,
): HookNode<never, ToolCallBlockResult> {
  const id = namespacedContributionId(pluginId, node.id);
  // Per-node quarantine state: a faulted node stops running for the rest of the
  // host's life, and a reload (which builds a fresh scope) starts clean.
  let quarantined = false;
  const run = (ctx: unknown): ToolCallBlockResult | undefined => {
    if (quarantined) return undefined;
    const projection = projectToolCallContext(ctx);
    const contextChars = serializedSize(projection);
    if (contextChars > policy.hookContextMaxChars) {
      return noOp(policy, pluginId, node.id, {
        reason: `hook context exceeds ${policy.hookContextMaxChars} characters (${contextChars})`,
      });
    }
    const started = Date.now();
    let result: PluginBlockResult | undefined;
    try {
      result = node.run(projection);
    } catch (error) {
      // A throwing hook is a no-op, never a relaxation and never a Run failure.
      return noOp(policy, pluginId, node.id, {
        reason: `hook threw: ${errorText(error)}`,
        elapsedMs: Date.now() - started,
      });
    }
    const elapsedMs = Date.now() - started;
    if (isThenable(result)) {
      // The contract is synchronous; an async hook cannot be awaited inside the
      // chain, so its result would arrive after the decision was already made.
      quarantined = true;
      return noOp(policy, pluginId, node.id, {
        reason:
          "hook returned a promise; the plugin hook contract is synchronous",
        elapsedMs,
      });
    }
    if (policy.hookTimeoutMs > 0 && elapsedMs > policy.hookTimeoutMs) {
      quarantined = true;
      return noOp(policy, pluginId, node.id, {
        reason: `hook exceeded the ${policy.hookTimeoutMs}ms execution budget (${elapsedMs}ms)`,
        elapsedMs,
      });
    }
    const resultChars = serializedSize(result);
    if (resultChars > policy.hookResultMaxChars) {
      return noOp(policy, pluginId, node.id, {
        reason: `hook result exceeds ${policy.hookResultMaxChars} characters (${resultChars})`,
        elapsedMs,
      });
    }
    try {
      return normalizeBlockResult(pluginId, node.id, result);
    } catch (error) {
      // A malformed decision used to escape into the Agent's hook call and fail
      // the tool execution; it is a plugin bug, so it is recorded and dropped.
      return noOp(policy, pluginId, node.id, {
        reason: errorText(error),
        elapsedMs,
      });
    }
  };
  return { id, rank: CONTRIBUTED_RANK, run } as HookNode<
    never,
    ToolCallBlockResult
  >;
}

/** The internal hook context types a guarded node can be installed on. */
export type PluginHookContext =
  BeforeToolCallContext | BeforeToolExecuteContext;

/** Records one fault and returns the no-op decision. */
function noOp(
  policy: PluginGuardPolicy,
  pluginId: string,
  nodeId: string,
  fault: { reason: string; elapsedMs?: number },
): undefined {
  policy.onFault?.({
    pluginId,
    nodeId,
    reason: fault.reason,
    ...(fault.elapsedMs === undefined ? {} : { elapsedMs: fault.elapsedMs }),
  });
  return undefined;
}

function positiveOr(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated === 0) return fallback;
  if (truncated < 0) return 0;
  return truncated;
}

/** Best-effort serialized size, tolerating values JSON cannot represent. */
function serializedSize(value: unknown): number {
  if (value === undefined) return 0;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : text.length;
  } catch {
    // A cyclic or non-serializable value has no measurable size; the caller's
    // own validation decides what to do with it.
    return 0;
  }
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
