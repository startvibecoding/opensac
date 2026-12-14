// Public plugin contract for out-of-repo plugins. This module must not import
// from `src/`: it re-exports the Cordis primitives plugins already use and
// defines the OpenSAC extension-point service shapes. The implementation host
// lives in `src/plugin/`.
//
// The versioned manifest/tool/observer contract used by the plugin package
// loader lives in `./types.ts` and is re-exported here so both plugin paths
// share one public module root.
//
// A plugin is an ordinary Cordis component:
//
//   import type { Context } from "opensac/plugin";
//   export const inject = ["opensacHooks"];
//   export function apply(ctx: Context) {
//     ctx.effect(() => ctx.opensacHooks.contribute("beforeToolCall", node));
//   }

import type { Plugin as CordisPlugin } from "@deepseek-ai/cordis";
export { Context, Service } from "@deepseek-ai/cordis";
export type { Disposable, Fiber, Inject, Plugin } from "@deepseek-ai/cordis";

/** Compatibility alias for the pre-4.2 Cordis `Component` type. */
export type Component<T = any> = CordisPlugin<T>;

/** Define an object plugin without runtime transformation (Cordis 4.2 helper). */
export function defineComponent<const P extends CordisPlugin.Object>(
  component: P,
): P {
  return component;
}

export * from "./types.ts";
export * from "./appearance.ts";

/** Stable Cordis service name for OpenSAC hook-chain contributions. */
export const OPEN_SAC_HOOKS_SERVICE = "opensacHooks";

/** Names of the built-in tool hook chains. */
export const HOOK_CHAIN_BEFORE_CALL = "beforeToolCall";
export const HOOK_CHAIN_BEFORE_EXECUTE = "beforeToolExecute";
export const HOOK_CHAIN_AFTER_CALL = "afterToolCall";

/** Kernel rank: pinned ahead of every contributed node. */
export const KERNEL_RANK = 0;
/** Contributor rank: always after kernel nodes. */
export const CONTRIBUTED_RANK = 1000;

/**
 * One hook node: a named transform from context to an optional result.
 * `rank` places kernel nodes before contributed nodes; `order` breaks ties
 * within a rank.
 */
export interface HookNode<Ctx, Res> {
  readonly id: string;
  readonly rank: number;
  readonly order?: number;
  readonly run: (ctx: Ctx) => Res | undefined;
}

/** Typed view over one named hook chain. */
export interface HookChainView<Ctx, Res> {
  readonly name: string;
  /** Current node ids in execution order. */
  ids(): string[];
  /** Freeze the chain into the Agent Core hook function. */
  compile(isBlocking: (res: Res) => boolean): (ctx: Ctx) => Res | undefined;
}

/** The service OpenSAC provides to plugins that want to contribute hooks. */
export interface OpenSacHooksService {
  /** Typed view over one named chain. */
  chain<Ctx, Res>(name: string): HookChainView<Ctx, Res>;
  /**
   * Contribute one node. Returns a disposer; return it from a `ctx.effect()`
   * setup so Cordis removes the node when the plugin unloads.
   */
  contribute<Ctx, Res>(name: string, node: HookNode<Ctx, Res>): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    opensacHooks: OpenSacHooksService;
  }
}
