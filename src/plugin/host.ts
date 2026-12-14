// The Cordis-backed plugin host. OpenSAC does not implement its own plugin
// lifecycle: Cordis owns plugin mounting, dependency-gated activation, effects
// and teardown. This module only wires the OpenSAC extension points into one
// root Cordis Context and exposes them as services.
//
// Plugin authors use the ordinary Cordis contract:
//
//   export const inject = ["opensacHooks"];
//   export function apply(ctx) {
//     ctx.effect(() => ctx.opensacHooks.contribute(HOOK_CHAIN_BEFORE_CALL, node));
//   }
//
// Cordis removes the contribution when the owning plugin fiber unloads, and
// `PluginHost.dispose()` tears down every mounted plugin in reverse order.
// The P2 package loader in `src/agentruntime/plugin/` mounts each accepted
// package here, so package plugins and ordinary Cordis plugins share one root.

import { Context, type Component, type Fiber } from "cordis";
import {
  HOOK_CHAIN_AFTER_CALL,
  HOOK_CHAIN_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE,
  type HookChainView,
  type HookNode,
  HookScope,
} from "../agentruntime/hook_chain.ts";
import {
  OPEN_SAC_HOOKS_SERVICE,
  type OpenSacHooksService,
} from "../../sdk/plugin/mod.ts";

export type { HookChainView, HookNode };

/** Default Cordis service name for OpenSAC hook-chain contributions. */
export { OPEN_SAC_HOOKS_SERVICE };

/** Services every OpenSAC plugin may inject, re-exported from the public SDK. */
export type { OpenSacHooksService };

/** All chains the host provisions by default. */
export const DEFAULT_HOOK_CHAINS: readonly string[] = [
  HOOK_CHAIN_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE,
  HOOK_CHAIN_AFTER_CALL,
];

/** Creates the OpenSAC hook service over one HookScope. */
export function createOpenSacHooksService(
  scope: HookScope,
): OpenSacHooksService {
  return {
    chain: <Ctx, Res>(name: string) => scope.chain<Ctx, Res>(name),
    contribute: <Ctx, Res>(name: string, node: HookNode<Ctx, Res>) =>
      scope.contribute(name, node),
  };
}

/** Options for a plugin host. */
export interface PluginHostOptions {
  /** Diagnostic name for the host fiber. */
  name?: string;
  /** Named hook chains to provision. Defaults to {@link DEFAULT_HOOK_CHAINS}. */
  hookChains?: Iterable<string>;
}

/**
 * Owns one root Cordis Context and the OpenSAC extension-point services.
 *
 * A host is itself a Cordis component: its hooks service is provided by the
 * host fiber, so disposing the host withdraws the service and every plugin
 * that injected it unloads first. Plugins are mounted with {@link use}.
 */
export class PluginHost {
  readonly ctx: Context;
  readonly hooks: HookScope;
  readonly #fiber: Fiber;
  #disposed = false;

  constructor(options: PluginHostOptions = {}) {
    this.ctx = new Context();
    const chains = options.hookChains ?? DEFAULT_HOOK_CHAINS;
    // The scope is created synchronously so callers can inspect and install
    // kernel nodes before plugins mount. Its contributions are still Cordis
    // effects; the host fiber only owns the service provision.
    const hooks = HookScope.create(chains, this.ctx);
    this.hooks = hooks;
    const service = createOpenSacHooksService(hooks);
    this.#fiber = this.ctx.use({
      name: options.name ?? "opensac/plugin-host",
      apply: (ctx: Context) => {
        ctx.provide(OPEN_SAC_HOOKS_SERVICE, service);
      },
    });
  }

  /** Resolves once the host fiber has finished activating. */
  async ready(): Promise<void> {
    await this.#fiber;
  }

  /** Mounts one Cordis plugin and returns its fiber. */
  use<P extends Component>(
    component: P,
    ...args: Component.Args<P>
  ): Fiber<Component.Instance<P>> {
    return this.ctx.use(component, ...args);
  }

  /** Look up a provided service by name (diagnostics and tests). */
  service<T = unknown>(name: string): T | undefined {
    return this.ctx.get(name) as T | undefined;
  }

  /**
   * Releases hook contributions, then disposes the host fiber. Cordis unloads
   * dependent plugins before withdrawing the service, so no plugin keeps a
   * reference to a released scope.
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // Cordis unloads dependent plugins before withdrawing the hooks service,
    // so their effects remove their own contributions first. Releasing the
    // scope afterwards catches any kernel-external contribution that was not
    // owned by a plugin fiber.
    await this.#fiber.dispose();
    this.hooks.release();
  }
}

/** Creates an OpenSAC plugin host. */
export function createPluginHost(options: PluginHostOptions = {}): PluginHost {
  return new PluginHost(options);
}
