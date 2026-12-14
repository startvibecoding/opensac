//
// `BuildRegistry` is the only registry-construction API for non-test adapters:
// it creates the base registry and applies explicit adapter tool policy while
// the Runtime owns sandbox, workdir, and lifecycle. Adapter tools arrive as
// named `RegistryContribution`s (the one registration door shared with future
// plugins). `MCPPolicy` describes adapter-specific MCP
// transport behavior while the Runtime owns client connection and release (the
// `connectMCP` methods live on SessionRuntime).

import { BROWSER_TOOL_CONTRIBUTION } from "../browser/mod.ts";
import { type MCPServer, mcpServerEnabled } from "../config/mcp.ts";
import { isPlanToolEnabled, type Settings } from "../config/settings.ts";
import { type Callbacks, type Client, closeClients } from "../mcp/mcp.ts";
import type { Manager as SandboxManager } from "../sandbox/sandbox.ts";
import type { Manager as SkillsManager } from "../skills/mod.ts";
import {
  installRegistryContributions,
  type RegistryContribution,
} from "../tools/contribution.ts";
import { createRegistry, type Registry } from "../tools/tool.ts";
import { createSkillRefContribution } from "../tools/skill_ref.ts";

// The contribution door is re-exported here so `agentruntime` stays the single
// Runtime surface adapters and the PluginLoader import from.
export {
  installRegistryContributions,
  orderedContributions,
  type RegistryContribution,
  RegistryContributionScope,
} from "../tools/contribution.ts";

/** Controls shared registry construction without letting adapters own it. */
export interface RegistryPolicy {
  registerDefaults: boolean;
  enablePlanTool?: boolean;
  skillsMgr?: SkillsManager;
  browser: boolean;
  /** Named, reversible tool contributions (the one registration door). */
  contributions?: readonly RegistryContribution[];
}

/**
 * Creates the base registry and applies explicit adapter tool policy. It is the
 * only registry construction API for non-test adapters.
 */
export function buildRegistry(
  workDir: string,
  sandboxMgr: SandboxManager | null | undefined,
  _settings: Settings | null | undefined,
  policy: RegistryPolicy,
): Registry {
  if ((workDir ?? "").trim() === "") {
    throw new Error("registry work directory is required");
  }
  const active =
    sandboxMgr === null || sandboxMgr === undefined
      ? undefined
      : sandboxMgr.getActive();
  const registry = createRegistry(workDir, active);
  if (policy.registerDefaults) {
    if (policy.enablePlanTool === undefined) {
      registry.registerDefaults();
    } else {
      registry.registerDefaultsWithPlanTool(policy.enablePlanTool);
    }
  }
  if (policy.skillsMgr !== null && policy.skillsMgr !== undefined) {
    createSkillRefContribution(policy.skillsMgr).register(registry);
  }
  // The browser tool is a built-in contribution, not a hardcoded branch: it
  // goes through the same named door as every adapter and (later) plugin
  // contribution, so enabling/disabling the capability is one register/release
  // pair with a stable id.
  if (policy.browser) {
    installRegistryContributions(registry, [BROWSER_TOOL_CONTRIBUTION]);
  }
  installRegistryContributions(registry, policy.contributions);
  return registry;
}

/** Describes adapter-specific MCP transport behavior. */
export interface MCPPolicy {
  servers: MCPServer[];
  callbacks?: Callbacks;
  optional: boolean;
  onError?: (err: unknown) => void;
}

/** Returns the configured plan-tool setting, or undefined when unset. */
export function defaultPlanToolPolicy(
  settings: Settings | null | undefined,
): boolean | undefined {
  if (settings === null || settings === undefined) {
    return undefined;
  }
  return isPlanToolEnabled(settings);
}

/** Releases clients held by legacy adapter aliases during migration. */
export function closeMCPClients(clients: Client[]): void {
  closeClients(clients);
}

/** Reports whether a configured MCP server is enabled (re-export shim). */
export function isMCPServerEnabled(server: MCPServer): boolean {
  return mcpServerEnabled(server);
}
