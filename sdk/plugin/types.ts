// Public plugin contract (`opensac/sdk/plugin`).
//
// This module is the only contract an out-of-repo plugin may code against: the
// manifest it declares, the seams it may contribute to, and the shapes those
// contributions carry. Like the rest of `sdk/`, it must not import from `src/`;
// the host-side loader in `src/agentruntime/plugin/` satisfies these types
// structurally and mounts each package on the Cordis host in `src/plugin/`.
//
// Deliberately narrow (proposal §11 risk 3): v1 whitelists tool contributions,
// two interception hook points, and read-only event observation. Everything
// else (commands, prompts, providers, compaction policy) stays closed until the
// narrow surface has proven itself.

import type {
  ExternalTool,
  ExternalToolPromptInfo,
  ExternalToolResult,
} from "../agent/external_tool.ts";
import type { AppearanceContribution } from "./appearance.ts";

export type { ExternalTool, ExternalToolPromptInfo, ExternalToolResult };

/**
 * The plugin API version this SDK implements. A plugin declares the version it
 * needs; the host rejects anything outside the range it supports (proposal
 * §6.6), so an incompatible plugin fails loudly at load time instead of
 * half-working at run time.
 */
export const PLUGIN_API_VERSION = 1;

/** The oldest plugin API version this host still loads. */
export const PLUGIN_API_MIN_VERSION = 1;

/** Contribution kinds a plugin manifest may declare. */
export type PluginContributionKind =
  "tools" | "hooks" | "events" | "cordis" | "appearance";

/** Interception points a plugin may contribute a hook node to. */
export type PluginHookPoint = "beforeToolCall" | "beforeToolExecute";

/** Where a plugin was loaded from (trust and overlay order depend on it). */
export type PluginSource = "builtin" | "global" | "project" | "declared";

/**
 * The `opensac` field of a plugin package's `package.json` (or a standalone
 * `opensac.plugin.json`). It is declarative only: no patch trees, no code.
 */
export interface PluginManifest {
  /** Stable plugin identity, for example `acme.search`. */
  id: string;
  /** Package-relative entry module, for example `./dist/plugin.js`. */
  entry: string;
  /** API version the plugin was written against. */
  apiVersion: number;
  /** The seams this plugin contributes to. */
  contributes: PluginContributionKind[];
  /** Required when `contributes` includes `hooks`. */
  hooks?: PluginHookPoint[];
  /** Optional engine constraints, for example `{ opensac: ">=0.1.0" }`. */
  engines?: Record<string, string>;
}

/** The tool-call facts a plugin hook may inspect. */
export interface PluginToolCallContext {
  toolName: string;
  args: Record<string, unknown>;
}

/** A plugin hook decision. Only `block: true` changes execution. */
export interface PluginBlockResult {
  block: boolean;
  reason: string;
}

/**
 * One interception node. The host runs contributed nodes after every kernel
 * node, so a plugin can only tighten a decision, never relax one.
 */
export interface PluginHookNode {
  /** Stable identity; the host namespaces it with the plugin id. */
  readonly id: string;
  run(ctx: PluginToolCallContext): PluginBlockResult | undefined;
}

/** One named group of tools a plugin contributes. */
export interface PluginToolContribution {
  /** Stable identity; the host namespaces it with the plugin id. */
  readonly id: string;
  /** Optional ordering within the contribution set: smaller registers earlier. */
  readonly order?: number;
  /** The tools this group registers. */
  tools(): ExternalTool[];
}

/**
 * One observed canonical event. The host delivers a frozen shallow copy of the
 * Runtime's canonical event; observers may read it and must not rewrite it.
 */
export type PluginEvent = Readonly<Record<string, unknown>>;

/** A read-only event observer. */
export type PluginEventListener = (event: PluginEvent) => void;

/** The seams a plugin's `register` receives. */
export interface PluginContext {
  /** The validated manifest of the plugin being registered. */
  readonly manifest: PluginManifest;
  /** The plugin id, for namespacing contributed ids. */
  readonly pluginId: string;
  readonly tools: {
    contribute(contribution: PluginToolContribution): void;
  };
  readonly hooks: {
    /**
     * Contributes one interception node. The point must be declared in the
     * manifest's `hooks`; an undeclared point is rejected by the host.
     */
    contribute(point: PluginHookPoint, node: PluginHookNode): void;
  };
  readonly events: {
    /** Subscribes a read-only observer; returns its unsubscribe handle. */
    subscribe(listener: PluginEventListener): () => void;
  };
  readonly appearance: {
    /** Contributes one validated appearance theme to the host. */
    contribute(contribution: AppearanceContribution): void;
  };
}

/** The shape of a plugin's entry module. */
export interface PluginModule {
  register(context: PluginContext): void | Promise<void>;
}
