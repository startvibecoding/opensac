// Adapters from the public plugin contract to the Runtime's internal seams.
//
// This is the `src/bootstrap` half of the plugin boundary: the SDK types stay
// free of `src/` imports, and everything a plugin hands over is translated here
// into the shapes the Runtime already owns (`RegistryContribution`, hook-chain
// nodes, event listeners). Translation is also where the host enforces the
// invariants plugins cannot be trusted to keep (proposal §6.5):
//
//   * contributed ids are namespaced with the plugin id so two plugins cannot
//     collide, and a duplicate within one plugin is rejected.
//
// The remaining §6.5 invariants — the hook execution budget plus the context and
// return size caps — live in `./guard.ts`, which wraps the node this module
// produces.

import { ExternalToolAdapter } from "../../agent/external_tool_adapter.ts";
import {
  type BeforeToolCallContext,
  type BeforeToolExecuteContext,
  type ToolCallBlockResult,
} from "../../agent/mod.ts";
import { CONTRIBUTED_RANK, type HookNode } from "../hook_chain.ts";
import type { RegistryContribution } from "../../tools/contribution.ts";
import type { Registry } from "../../tools/tool.ts";
import type {
  PluginBlockResult,
  PluginHookNode,
  PluginToolCallContext,
  PluginToolContribution,
} from "../../../sdk/plugin/types.ts";

/** Maximum length of a plugin-supplied block reason. */
export const PLUGIN_REASON_MAX_CHARS = 2000;

/**
 * A plugin tool contribution whose `release` may be called without a registry:
 * it revokes the tools from every registry the contribution reached.
 */
export interface PluginToolRegistryContribution extends RegistryContribution {
  release(registry?: Registry): void;
}

/** Prefixes a contributed id with its plugin id. */
export function namespacedContributionId(pluginId: string, id: string): string {
  return `plugin:${pluginId}:${id}`;
}

/**
 * Wraps one plugin tool group as a named registry contribution. The tools are
 * adapted with the reviewed public `ExternalTool` bridge, so a plugin tool gets
 * the same system-prompt hints, parameter decoding, and error mapping as any
 * host-provided external tool.
 */
export function pluginToolContribution(
  pluginId: string,
  contribution: PluginToolContribution,
): PluginToolRegistryContribution {
  const id = namespacedContributionId(pluginId, contribution.id);
  // Per-contribution state: the names this contribution registered on each
  // registry it was installed on, so a release revokes exactly those tools
  // wherever they were installed.
  const installed = new Map<Registry, string[]>();
  return {
    id,
    ...(contribution.order === undefined ? {} : { order: contribution.order }),
    register(registry: Registry): void {
      const tools = contribution.tools();
      if (!Array.isArray(tools)) {
        throw new Error(`plugin ${pluginId}: tools() must return an array`);
      }
      const names: string[] = [];
      for (const tool of tools) {
        const name = tool?.name?.() ?? "";
        if (name === "") {
          throw new Error(
            `plugin ${pluginId}: every contributed tool must have a name`,
          );
        }
        if (registry.get(name) !== undefined) {
          throw new Error(
            `plugin ${pluginId}: tool ${name} is already registered; plugins may not shadow existing tools`,
          );
        }
        registry.register(new ExternalToolAdapter(tool));
        names.push(name);
      }
      installed.set(registry, names);
    },
    // The registry argument is optional: releasing the contribution revokes it
    // from every registry it was installed on, which is what a plugin uninstall
    // needs (the scope does not track the Runtime's registries).
    release(registry?: Registry): void {
      const targets = new Set<Registry>(installed.keys());
      if (registry !== undefined) targets.add(registry);
      for (const target of targets) {
        for (const name of installed.get(target) ?? []) {
          target.remove(name);
        }
      }
      installed.clear();
    },
  };
}

/**
 * Wraps one plugin hook node as a hook-chain node at CONTRIBUTED_RANK.
 *
 * `guardPluginHookNode` is the production door: it composes this translation
 * with the host-side guards. The bare translation stays exported for the tests
 * that pin the context projection and the result validation.
 */
export function pluginHookNode(
  pluginId: string,
  node: PluginHookNode,
): HookNode<never, ToolCallBlockResult> {
  const id = namespacedContributionId(pluginId, node.id);
  const run = (ctx: unknown): ToolCallBlockResult | undefined => {
    const projection: PluginToolCallContext = projectToolCallContext(ctx);
    let result: PluginBlockResult | undefined;
    try {
      result = node.run(projection);
    } catch {
      // A throwing hook is a no-op, never a relaxation and never a Run failure.
      return undefined;
    }
    return normalizeBlockResult(pluginId, node.id, result);
  };
  // Both hook points share one context projection, so the node is erased to
  // `never` here and restored per chain slot by the chain builders.
  return { id, rank: CONTRIBUTED_RANK, run } as HookNode<
    never,
    ToolCallBlockResult
  >;
}

/**
 * Projects the internal hook context onto the public shape. Only the two facts
 * the contract exposes are copied; the internal context never reaches a plugin.
 *
 * The projected `args` is a frozen shallow copy: a plugin that writes to it gets
 * a recorded fault instead of silently mutating the Agent's own tool arguments.
 */
export function projectToolCallContext(ctx: unknown): PluginToolCallContext {
  const record = (ctx ?? {}) as Record<string, unknown>;
  const toolCall = (record["toolCall"] ?? {}) as Record<string, unknown>;
  const args = record["args"];
  return {
    toolName: typeof toolCall["name"] === "string" ? toolCall["name"] : "",
    args:
      args !== null && typeof args === "object" && !Array.isArray(args)
        ? Object.freeze({ ...(args as Record<string, unknown>) })
        : {},
  };
}

/**
 * Validates a plugin decision. A malformed or oversized result is dropped
 * (recorded by the caller's error handler) instead of being coerced, so a
 * plugin bug can never turn into an implicit allow of something it meant to
 * block — nor into an implicit block of a safe call.
 */
export function normalizeBlockResult(
  pluginId: string,
  nodeId: string,
  result: PluginBlockResult | undefined,
): ToolCallBlockResult | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result !== "object") {
    throw new Error(
      `plugin ${pluginId}: hook ${nodeId} must return an object or undefined`,
    );
  }
  if (typeof result.block !== "boolean") {
    throw new Error(
      `plugin ${pluginId}: hook ${nodeId} must return a boolean block field`,
    );
  }
  const reason = typeof result.reason === "string" ? result.reason : "";
  if (result.block === false) return undefined;
  if (reason.length > PLUGIN_REASON_MAX_CHARS) {
    throw new Error(
      `plugin ${pluginId}: hook ${nodeId} reason exceeds ${PLUGIN_REASON_MAX_CHARS} characters`,
    );
  }
  return { block: true, reason };
}

/** The internal hook context types a plugin node can be installed on. */
export type PluginHookContext =
  BeforeToolCallContext | BeforeToolExecuteContext;
