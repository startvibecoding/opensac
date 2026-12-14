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

export { Context, Service, defineComponent } from "cordis";
export type { Component, Disposable, Fiber, Inject } from "cordis";

export * from "./types.ts";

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

declare module "cordis" {
  interface Context {
    opensacHooks: OpenSacHooksService;
  }
}
