//
// `createAgentManager` is the shared construction path that binds a
// provider-specific execution to a front-end-neutral Runtime: it builds an
// `AgentFactory` and `AgentManager` from the Runtime's sandbox, context, rules,
// and skills, installs the Runtime ownership fences, and resolves every mode
// through the one source-of-truth policy. Adapters must call this instead of
// assembling an `AgentFactory` independently.
//
// The Go `*SessionRuntime` receiver maps to the narrow `AgentManagerRuntime`
// view so the constructor can land before the SessionRuntime slice and so the
// function has no import cycle with it.

import {
  type AgentManager,
  type BeforeToolCallContext,
  createAgentFactory,
  createMemberDefRegistry,
  type MemberDef,
  type MemberMailbox,
  type ToolCallBlockResult,
} from "../agent/mod.ts";
import { createAgentManager as buildAgentManagerImpl } from "../agent/manager.ts";
import { type AgentFactoryOptions } from "../agent/factory.ts";
import { type AllowConfig } from "../config/allow.ts";
import { type Settings } from "../config/settings.ts";
import { compactionSettingsFromContributions } from "../context/compaction_contribution.ts";
import type { CompactionSettings } from "../context/compaction.ts";
import { type Model } from "../provider/types.ts";
import { type Provider } from "../provider/provider.ts";
import type { Manager as SessionManager } from "../session/manager.ts";
import type { Manager as SandboxManager } from "../sandbox/sandbox.ts";
import type { Manager as SkillsManager } from "../skills/mod.ts";
import {
  type ExecutionPolicy,
  MODE_YOLO,
  policyForSource,
  type RuntimeSource,
  SOURCE_UNKNOWN,
  type SourceResolutionInput,
} from "./source.ts";
import { sandboxBashApproval } from "./tool_policy.ts";
import { resolveRunSandbox as resolveRunSandboxForMode } from "./mode_sandbox.ts";
import type { ApprovalReviewOutcome } from "../agent/agent.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { Level } from "../sandbox/sandbox.ts";
import {
  resolveManagerPolicy,
  resolveManagerSource,
} from "./session_source.ts";
import { type ToolFenceRuntime } from "./tool_fence.ts";
import {
  buildBeforeToolExecuteChain,
  buildManagerBeforeToolCallChain,
  isBlockingToolResult,
} from "./tool_hook_chains.ts";
import type { HookNode } from "./hook_chain.ts";

/**
 * The Runtime view `createAgentManager` consumes. A SessionRuntime satisfies it
 * structurally; tests may supply a minimal stand-in.
 */
export interface AgentManagerRuntime extends ToolFenceRuntime {
  readonly entrySource: RuntimeSource;
  /**
   * The contributed hook nodes for one interception point (P2 plugins; the
   * SessionRuntime supplies its plugin host's nodes). Contributed nodes always
   * run after the kernel policy nodes.
   */
  pluginHookNodes?(
    point: "beforeToolCall" | "beforeToolExecute",
  ): HookNode<never, unknown>[];
  /** Resolves compression settings through the active plugin contribution. */
  compactionSettings?(settings: Settings | undefined): CompactionSettings;
  readonly sandboxMgr: SandboxManager | undefined;
  readonly sandboxEnabled?: boolean;
  readonly workDir?: string;
  readonly registry?: { getSandbox(): Sandbox | undefined } | null;
  /** Resolves one run's sandbox backend through the shared mode preset. */
  resolveRunSandbox?(
    mode: string,
    directory: string,
    settings: Settings | undefined,
    inherited?: Level,
  ): { sandbox: Sandbox; error?: Error };
  /** Runs the Runtime-owned independent approval reviewer. */
  reviewApproval?(
    parent: import("../agent/agent.ts").Agent,
    approvalId: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    ctx: import("../agent/run_context.ts").RunContext | undefined,
  ): Promise<ApprovalReviewOutcome | undefined>;
  readonly extraContext: string;
  readonly ruleContent: string;
  readonly skillsMgr: SkillsManager | undefined;
  resolvedExecutionPolicy(defaultMode: string): ExecutionPolicy;
  expertState(): {
    binding: AgentManagerExpertBinding | null;
    mailbox: MemberMailbox | null;
  };
}

/** The expert identity fields the manager constructor consumes. */
export interface AgentManagerExpertBinding {
  id: string;
  team: boolean;
  identityPrompt: string;
  rosterPrompt: string;
  memberDefs: MemberDef[];
}

/** Binds provider-specific execution dependencies to a shared Runtime. */
export interface AgentManagerOptions {
  runtime: AgentManagerRuntime;
  provider: Provider;
  model: Model;
  settings: Settings;
  providerName?: string;
  allow?: AllowConfig;
  multiAgentEnabled?: boolean;
  delegateEnabled?: boolean;
  workflowsEnabled?: boolean;
}

/**
 * Constructs an AgentFactory and AgentManager using the shared runtime's
 * sandbox, context, rules and skills. All entry points should use this path
 * instead of assembling AgentFactory arguments independently.
 */
export function createAgentManager(opts: AgentManagerOptions): AgentManager {
  if (!opts || !opts.runtime) {
    throw new Error("agent runtime is required");
  }
  if (!opts.settings) {
    throw new Error("agent runtime settings are required");
  }
  if (!opts.provider) {
    throw new Error("agent provider is required");
  }
  if (!opts.model) {
    throw new Error("agent model is required");
  }
  const runtime = opts.runtime;
  const policy = runtime.resolvedExecutionPolicy(MODE_YOLO);
  const runtimeManager = runtime.manager;
  const entrySource = runtime.entrySource;
  // The Runtime's session manager is authoritative. Do not let a caller's
  // settings pointer redirect sub-agents to the platform-default session DB:
  // that would split child execution and durable state from the parent run.
  const effectiveSettings: Settings = { ...opts.settings };
  if (runtimeManager !== undefined && runtimeManager.getSessionDir() !== "") {
    effectiveSettings.sessionDir = runtimeManager.getSessionDir();
  }
  // A team expert binding forces multi-agent capability for the session at the
  // shared manager boundary; adapters may not downgrade it.
  const expertState = runtime.expertState();
  const expertBinding = expertState.binding;
  const mailbox = expertState.mailbox;
  const multiAgentEnabled =
    (opts.multiAgentEnabled ?? false) ||
    (expertBinding !== null && expertBinding.team);
  let expertIdentity = "";
  let expertRoster = "";
  if (expertBinding !== null) {
    expertIdentity = expertBinding.identityPrompt;
    expertRoster = expertBinding.rosterPrompt;
  }
  const currentSourceFor = (
    manager: SessionManager | undefined,
  ): RuntimeSource => {
    if (manager !== undefined && manager === runtimeManager) {
      return policy.source;
    }
    return SOURCE_UNKNOWN;
  };
  const compaction =
    opts.runtime.compactionSettings?.(effectiveSettings) ??
    compactionSettingsFromContributions(undefined, effectiveSettings);
  const factoryOptions: AgentFactoryOptions = {
    multiAgentEnabled,
    delegateEnabled: opts.delegateEnabled ?? false,
    workflowsEnabled: opts.workflowsEnabled ?? false,
    providerName: opts.providerName,
    allow: opts.allow,
    // The tool hooks are one ordered chain per hook point, shared with
    // `SessionRuntime.BuildAgent` (see ./tool_hook_chains.ts): kernel nodes
    // pin to KERNEL_RANK, so neither the per-session policy nor the
    // manager-level policy can be reordered behind an adapter contribution.
    // The per-session policy resolves from the bound session's own source and
    // runs first; the manager-level policy resolved for this runtime runs
    // second, which is the order the previous pairwise composition had.
    beforeToolCallForSession: (
      manager: SessionManager | undefined,
    ):
      | ((ctx: BeforeToolCallContext) => ToolCallBlockResult | undefined)
      | undefined => {
      if (manager === undefined) {
        return undefined;
      }
      const input: SourceResolutionInput = {
        current: currentSourceFor(manager),
        requested: entrySource,
      };
      try {
        const resolved = resolveManagerSource(manager, input);
        return buildManagerBeforeToolCallChain(
          policyForSource(resolved.source, MODE_YOLO),
          policy,
          runtime.pluginHookNodes?.("beforeToolCall"),
        ).compile(isBlockingToolResult);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return () => ({ block: true, reason });
      }
    },
    beforeToolExecute:
      buildBeforeToolExecuteChain(runtime).compile(isBlockingToolResult),
    forcedMode: policy.forcedMode(),
    resolveSandbox: (mode, directory, settings, inherited) => {
      if (runtime.resolveRunSandbox !== undefined) {
        return runtime.resolveRunSandbox(mode, directory, settings, inherited);
      }
      return resolveRunSandboxForMode(
        mode,
        directory !== "" ? directory : (runtime.workDir ?? ""),
        settings ?? effectiveSettings,
        runtime.sandboxMgr,
        runtime.registry?.getSandbox(),
        runtime.sandboxEnabled === true,
        inherited,
      );
    },
    bashApproval: sandboxBashApproval,
    approvalReview: (parent, approvalId, callId, toolName, args, ctx) =>
      runtime.reviewApproval !== undefined
        ? runtime.reviewApproval(
            parent,
            approvalId,
            callId,
            toolName,
            args,
            ctx,
          )
        : Promise.resolve(undefined),
    resolveMode: (
      manager: SessionManager | undefined,
      requestedMode: string,
    ): string => {
      if (manager === undefined) {
        return policy.resolveMode("", requestedMode);
      }
      const input: SourceResolutionInput = {
        current: currentSourceFor(manager),
        requested: entrySource,
      };
      return resolveManagerPolicy(manager, input, "", requestedMode, MODE_YOLO)
        .mode;
    },
    expertIdentity,
    expertRoster,
  };
  const factory = createAgentFactory(
    opts.provider,
    opts.model,
    effectiveSettings,
    runtime.sandboxMgr,
    runtime.extraContext,
    runtime.ruleContent,
    runtime.skillsMgr,
    compaction,
    undefined,
    factoryOptions,
  );
  const manager = buildAgentManagerImpl(factory);
  // The session mailbox is installed for every session, not only for teams: a
  // member's question or completion must reach an active lead wherever members
  // can run (multi-agent, delegate, or workflow modes), and subagent_wait must
  // not be a dead tool outside a team binding. Only a bound team may hold its
  // run open for members, so the wrap-up wait stays team-only and unattended
  // entry points never gain a multi-minute wait.
  let members: ReturnType<typeof createMemberDefRegistry> | undefined;
  let expertID = "";
  let teamBound = false;
  if (expertBinding !== null) {
    members = createMemberDefRegistry(expertBinding.memberDefs);
    expertID = expertBinding.id;
    teamBound = expertBinding.team;
  }
  if (mailbox !== null || expertBinding !== null) {
    manager.setMemberContext(members, mailbox ?? undefined, expertID);
    manager.setMemberWaitEnabled(teamBound);
  }
  return manager;
}
