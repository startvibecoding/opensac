// The ordered, reversible tool-hook chain. This is the P1 seam that replaces
// the pairwise `composeBeforeToolCall`/`composeBeforeToolExecute` helpers with
// one named, multi-node pipeline per hook point, while preserving the exact
// short-circuit behavior the Agent Core relies on: the first node that returns
// a blocking result wins and later nodes never run.
//
// Nodes carry a stable identity and a placement rank so the Runtime-owned
// kernel nodes (the policy gate and the ownership fence) stay pinned ahead of
// any adapter- or plugin-contributed node. A contributed node is registered
// through a `HookScope`; releasing that scope removes exactly its contributions
// in reverse order, which is the reversibility half of the plugin contract
// (§6.3 of docs/proposal/everything-is-a-plugin-proposal.md). Nothing here
// imports the Agent: the chain is generic over the hook context/result types.
//
// Reversibility is owned by Cordis: every contributed node is registered as a
// `ctx.effect()` on the scope's owning context, so the framework's effect stack
// tracks and disposes it. This module only keeps an ordered view of the nodes
// and the disposable handles Cordis returns.

import { Context, type Disposable } from "cordis";
import {
  HOOK_CHAIN_AFTER_CALL as PUBLIC_AFTER_CALL,
  HOOK_CHAIN_BEFORE_CALL as PUBLIC_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE as PUBLIC_BEFORE_EXECUTE,
} from "../../sdk/plugin/mod.ts";

/** One hook node: a named transform from context to an optional block. */
export interface HookNode<Ctx, Res> {
  /** Stable identity; duplicates are rejected at install time. */
  readonly id: string;
  /**
   * Lower ranks run earlier. Kernel nodes use {@link KERNEL_RANK}; adapters
   * and plugins use {@link CONTRIBUTED_RANK} or higher, so they can never be
   * reordered ahead of the fence by construction.
   */
  readonly rank: number;
  /** Optional tiebreaker within one rank: smaller runs earlier. */
  readonly order?: number;
  readonly run: (ctx: Ctx) => Res | undefined;
}

/** Rank reserved for Runtime-owned kernel nodes (policy gate, ownership fence). */
export const KERNEL_RANK = 0;
/** Rank for adapter/plugin contributions; always after every kernel node. */
export const CONTRIBUTED_RANK = 1000;

/** Comparison: rank asc, then order asc, then insertion seq asc. */
function compareNodes<Ctx, Res>(
  a: SeqNode<Ctx, Res>,
  b: SeqNode<Ctx, Res>,
): number {
  if (a.node.rank !== b.node.rank) return a.node.rank - b.node.rank;
  const ao = a.node.order ?? 0;
  const bo = b.node.order ?? 0;
  if (ao !== bo) return ao - bo;
  return a.seq - b.seq;
}

interface SeqNode<Ctx, Res> {
  node: HookNode<Ctx, Res>;
  seq: number;
}

/**
 * An immutable, sorted snapshot of hook nodes compiled into a single callable.
 * Building the chain sorts once; the returned function walks the frozen array
 * with no per-call allocation, matching the old composed-closure cost profile.
 */
export class HookChain<Ctx, Res> {
  readonly #nodes: ReadonlyArray<SeqNode<Ctx, Res>>;
  readonly #seq: number;

  private constructor(nodes: ReadonlyArray<SeqNode<Ctx, Res>>, seq: number) {
    this.#nodes = nodes;
    this.#seq = seq;
  }

  /** An empty chain: invoking it always yields `undefined` (allow). */
  static empty<Ctx, Res>(): HookChain<Ctx, Res> {
    return new HookChain<Ctx, Res>([], 0);
  }

  /** Number of registered nodes. */
  get size(): number {
    return this.#nodes.length;
  }

  /** True when no node is registered. */
  get isEmpty(): boolean {
    return this.#nodes.length === 0;
  }

  /** Returns a chain with `node` appended, sorted by rank/order/seq. */
  with(node: HookNode<Ctx, Res>): HookChain<Ctx, Res> {
    for (const existing of this.#nodes) {
      if (existing.node.id === node.id) {
        throw new Error(`duplicate hook node id: ${node.id}`);
      }
    }
    const next: SeqNode<Ctx, Res>[] = [
      ...this.#nodes,
      { node, seq: this.#seq },
    ];
    next.sort(compareNodes);
    return new HookChain<Ctx, Res>(next, this.#seq + 1);
  }

  /** Returns a chain with every node whose id is `id` removed. */
  without(id: string): HookChain<Ctx, Res> {
    const kept = this.#nodes.filter((entry) => entry.node.id !== id);
    if (kept.length === this.#nodes.length) return this;
    return new HookChain<Ctx, Res>(kept, this.#seq);
  }

  /** Registered ids in execution order (diagnostics and tests). */
  ids(): string[] {
    return this.#nodes.map((entry) => entry.node.id);
  }

  /**
   * Runs the chain over `ctx`, short-circuiting on the first blocking result.
   * When no node blocks, returns the last non-`undefined` result (so a
   * non-blocking transform still reaches the Agent), exactly like the previous
   * right-biased pairwise composition.
   */
  invoke(ctx: Ctx, isBlocking: (res: Res) => boolean): Res | undefined {
    let last: Res | undefined;
    for (const entry of this.#nodes) {
      const result = entry.node.run(ctx);
      if (result === undefined) continue;
      if (isBlocking(result)) return result;
      last = result;
    }
    return last;
  }

  /**
   * Freezes the chain into the single `(ctx) => Res | undefined` hook the
   * Agent Core config expects. `isBlocking` decides short-circuit per hook
   * type (both current hooks use `result.block`, kept explicit so this module
   * stays independent of the Agent types).
   */
  compile(isBlocking: (res: Res) => boolean): (ctx: Ctx) => Res | undefined {
    const frozen = this.#nodes;
    return (ctx: Ctx): Res | undefined => {
      let last: Res | undefined;
      for (const entry of frozen) {
        const result = entry.node.run(ctx);
        if (result === undefined) continue;
        if (isBlocking(result)) return result;
        last = result;
      }
      return last;
    };
  }
}

/**
 * One mutable chain slot. Concrete context/result types are erased here (a
 * heterogeneous map) and restored per-slot by {@link HookChainView}. `Ctx` is
 * pinned to `never` so the contravariant position accepts any real context;
 * `Res` stays `unknown` because block predicates are passed explicitly.
 */
interface ChainSlot {
  chain: HookChain<never, unknown>;
}

/**
 * A reversible registration handle for one contributor (an adapter build or a
 * future plugin). Every node added through the scope is tracked; releasing the
 * scope removes exactly its contributions in reverse insertion order while
 * leaving kernel nodes untouched. Releasing twice is a no-op.
 *
 * Chains are heterogeneous, so slots hold erased `HookChain<never, unknown>`;
 * the typed {@link chain} view restores one slot to its real context/result
 * types for compile-time-checked reads and contributions.
 */
export class HookScope {
  readonly #slots: Map<string, ChainSlot>;
  readonly #ctx: Context;
  readonly #disposers: Array<Disposable<unknown>> = [];
  #released = false;

  constructor(slots: Map<string, ChainSlot>, ctx: Context) {
    this.#slots = slots;
    this.#ctx = ctx;
  }

  /** Builds a scope over an initial set of named empty chains. */
  static create(names: Iterable<string>, ctx?: Context): HookScope {
    const slots = new Map<string, ChainSlot>();
    for (const name of names) {
      slots.set(name, { chain: HookChain.empty<never, unknown>() });
    }
    return new HookScope(slots, ctx ?? new Context());
  }

  /**
   * Installs a kernel node directly on a slot, outside the tracked
   * contribution set, so it survives every {@link release}. Used only by the
   * Runtime-owned nodes (policy gate, ownership fence).
   */
  installKernel<Ctx, Res>(name: string, node: HookNode<Ctx, Res>): void {
    const slot = this.#slots.get(name);
    if (slot === undefined) throw new Error(`unknown hook chain: ${name}`);
    // Type-erased at the heterogeneous slot boundary; narrowed by HookChainView.
    slot.chain = slot.chain.with(node as unknown as HookNode<never, unknown>);
  }

  /** Returns a typed view of one chain slot. */
  chain<Ctx, Res>(name: string): HookChainView<Ctx, Res> {
    const slot = this.#slots.get(name);
    if (slot === undefined) throw new Error(`unknown hook chain: ${name}`);
    return new HookChainView<Ctx, Res>(name, slot, this);
  }

  /**
   * Registers one node into a chain slot through a Cordis effect and returns
   * the effect's disposable handle. The caller can wrap it in its own
   * `ctx.effect(() => ...)` so the node is removed when that owning plugin
   * unloads; {@link release} remains the scope-wide teardown.
   */
  contribute<Ctx, Res>(
    name: string,
    node: HookNode<Ctx, Res>,
  ): Disposable<unknown> {
    if (this.#released) {
      throw new Error(`hook scope already released (chain ${name})`);
    }
    const slot = this.#slots.get(name);
    if (slot === undefined) throw new Error(`unknown hook chain: ${name}`);
    const dispose = this.#ctx.effect(() => {
      slot.chain = slot.chain.with(node as unknown as HookNode<never, unknown>);
      return () => {
        slot.chain = slot.chain.without(node.id);
      };
    }, `hook:${name}:${node.id}`);
    this.#disposers.push(dispose);
    return dispose;
  }

  /** Removes this scope's contributions in reverse order; idempotent. */
  release(): void {
    if (this.#released) return;
    for (let i = this.#disposers.length - 1; i >= 0; i--) {
      this.#disposers[i]();
    }
    this.#disposers.length = 0;
    this.#released = true;
  }

  /** True after {@link release}. */
  get released(): boolean {
    return this.#released;
  }
}

/** Typed read/contribute edge over one heterogeneous chain slot. */
export class HookChainView<Ctx, Res> {
  readonly name: string;
  readonly slot: ChainSlot;
  readonly scope: HookScope;

  constructor(name: string, slot: ChainSlot, scope: HookScope) {
    this.name = name;
    this.slot = slot;
    this.scope = scope;
  }

  /** Contributes one node through the owning scope (tracked, reversible). */
  contribute(node: HookNode<Ctx, Res>): Disposable<unknown> {
    return this.scope.contribute(this.name, node);
  }

  /** The current registered ids in execution order. */
  ids(): string[] {
    return (this.slot.chain as unknown as HookChain<Ctx, Res>).ids();
  }

  /** Compiles the slot into the single Agent-Core hook function. */
  compile(isBlocking: (res: Res) => boolean): (ctx: Ctx) => Res | undefined {
    return (this.slot.chain as unknown as HookChain<Ctx, Res>).compile(
      isBlocking,
    );
  }
}

/** Names of the built-in tool hook chains, re-exported from the public SDK. */
export const HOOK_CHAIN_BEFORE_CALL = PUBLIC_BEFORE_CALL;
export const HOOK_CHAIN_BEFORE_EXECUTE = PUBLIC_BEFORE_EXECUTE;
export const HOOK_CHAIN_AFTER_CALL = PUBLIC_AFTER_CALL;
