// The ACP tool registry contributions.
//
// ACP used to install its interactive tools through one anonymous
// `RegistryPolicy.mutators` callback. That callback had no identity, no
// inverse, and no ordering guarantee, so the tools it registered could not be
// revoked or audited. Each tool group is now a named `RegistryContribution`
// with the exact inverse of what it registers — the same registration door
// built-ins and future out-of-repo plugins share (proposal §7, P1d).
//
// Team experts receive a session-scoped manager after their Runtime is
// attached, so the manager-dependent contributions stay conditional on the
// legacy shared `agentMgr`: they serve explicit ACP multi-agent mode only.

import {
  registerDelegateSubAgentTool,
  registerSubAgentTools,
  subAgentToolNames,
  type AgentManager,
} from "../agent/mod.ts";
import { installRegistryContributions } from "../agentruntime/registry.ts";
import type { RegistryContribution } from "../tools/contribution.ts";
import type { Registry } from "../tools/tool.ts";
import { QuestionTool } from "../tools/question.ts";
import { registerWorkflowTools } from "../workflow/tools.ts";

/** The tool names the workflow tool group registers. */
export const WORKFLOW_TOOL_NAMES = [
  "workflow_lint",
  "workflow_run",
  "workflow_status",
  "workflow_cancel",
];

/** The delegate tool name (one bounded blocking sub-agent). */
export const DELEGATE_TOOL_NAME = "delegate_subagent";

/** The capabilities that decide which ACP tool groups are installed. */
export interface ACPToolContributionOptions {
  agentMgr: AgentManager | null;
  multiAgent: boolean;
  delegate: boolean;
  workflows: boolean;
}

function removeTools(registry: Registry, names: readonly string[]): void {
  for (const name of names) registry.remove(name);
}

/**
 * Builds the named ACP contributions in install order. The question tool is
 * always installed (ACP maps it to `request_permission`); the manager-bound
 * groups follow in their historical order.
 */
export function acpToolContributions(
  opts: ACPToolContributionOptions,
): RegistryContribution[] {
  const contributions: RegistryContribution[] = [
    {
      id: "acp:question-tool",
      // The interactive question tool is exposed in legacy plan and agent
      // modes (see Registry.ModeTools). ACP maps it to request_permission.
      register(registry: Registry): void {
        registry.register(new QuestionTool(registry));
      },
      release(registry: Registry): void {
        registry.remove("question");
      },
    },
  ];
  if (opts.agentMgr !== null) {
    const manager = opts.agentMgr;
    if (opts.multiAgent) {
      contributions.push({
        id: "acp:subagent-tools",
        register(registry: Registry): void {
          registerSubAgentTools(registry, manager);
        },
        release(registry: Registry): void {
          removeTools(registry, subAgentToolNames());
        },
      });
    }
    if (opts.delegate) {
      contributions.push({
        id: "acp:delegate-tool",
        register(registry: Registry): void {
          registerDelegateSubAgentTool(registry, manager);
        },
        release(registry: Registry): void {
          registry.remove(DELEGATE_TOOL_NAME);
        },
      });
    }
    if (opts.workflows) {
      contributions.push({
        id: "acp:workflow-tools",
        register(registry: Registry): void {
          registerWorkflowTools(registry, { manager });
        },
        release(registry: Registry): void {
          removeTools(registry, WORKFLOW_TOOL_NAMES);
        },
      });
    }
  }
  return contributions;
}

/**
 * Installs the ACP contributions and returns the owning scope, so a caller that
 * must revoke them later (a capability change, a re-registered team manager)
 * releases exactly these tools and nothing else.
 */
export function installACPToolContributions(
  registry: Registry,
  opts: ACPToolContributionOptions,
): ReturnType<typeof installRegistryContributions> {
  return installRegistryContributions(registry, acpToolContributions(opts));
}
