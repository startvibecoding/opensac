import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  CONTRIBUTED_RANK,
  HookChain,
  HookScope,
  HOOK_CHAIN_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE,
  KERNEL_RANK,
  type HookNode,
} from "./hook_chain.ts";
import { composeBeforeToolExecute } from "./session_runtime.ts";
import { composeBeforeToolCall } from "../agent/factory.ts";
import type {
  BeforeToolCallContext,
  BeforeToolExecuteContext,
} from "../agent/mod.ts";
import type { ToolCallBlockResult } from "../agent/mod.ts";

type AnyCtx = BeforeToolCallContext | BeforeToolExecuteContext;

function block(reason: string): ToolCallBlockResult {
  return { block: true, reason } as unknown as ToolCallBlockResult;
}

function node<Ctx>(
  id: string,
  rank: number,
  result: ToolCallBlockResult | undefined,
  order?: number,
): HookNode<Ctx, ToolCallBlockResult> {
  return {
    id,
    rank,
    run: () => result,
    ...(order === undefined ? {} : { order }),
  };
}

const isBlocking = (r: ToolCallBlockResult): boolean => r.block === true;

test("empty chain allows (undefined) like no hook", () => {
  const chain = HookChain.empty<AnyCtx, ToolCallBlockResult>();
  assert.equal(chain.isEmpty, true);
  assert.equal(chain.compile(isBlocking)({} as AnyCtx), undefined);
});

test("single blocking node short-circuits", () => {
  const chain = HookChain.empty<AnyCtx, ToolCallBlockResult>().with(
    node("a", KERNEL_RANK, block("nope")),
  );
  let ran = false;
  const withSecond = chain.with({
    id: "b",
    rank: CONTRIBUTED_RANK,
    run: () => {
      ran = true;
      return undefined;
    },
  });
  const res = withSecond.compile(isBlocking)({} as AnyCtx);
  assert.equal(res?.reason, "nope");
  assert.equal(ran, false, "later nodes must not run after a block");
});

test("non-blocking transform is returned when nothing blocks", () => {
  const passthrough = { block: false } as unknown as ToolCallBlockResult;
  const chain = HookChain.empty<AnyCtx, ToolCallBlockResult>()
    .with(node("a", KERNEL_RANK, undefined))
    .with(node("b", CONTRIBUTED_RANK, passthrough));
  assert.equal(chain.compile(isBlocking)({} as AnyCtx), passthrough);
});

test("kernel rank always runs before contributed rank regardless of insert order", () => {
  const order: string[] = [];
  const track = (
    id: string,
    rank: number,
  ): HookNode<AnyCtx, ToolCallBlockResult> => ({
    id,
    rank,
    run: () => {
      order.push(id);
      return undefined;
    },
  });
  const chain = HookChain.empty<AnyCtx, ToolCallBlockResult>()
    .with(track("contributed", CONTRIBUTED_RANK))
    .with(track("kernel", KERNEL_RANK));
  chain.compile(isBlocking)({} as AnyCtx);
  assert.deepEqual(order, ["kernel", "contributed"]);
});

test("duplicate node id is rejected", () => {
  const chain = HookChain.empty<AnyCtx, ToolCallBlockResult>().with(
    node("dup", KERNEL_RANK, undefined),
  );
  assert.throws(
    () => chain.with(node("dup", CONTRIBUTED_RANK, undefined)),
    /duplicate hook node id/,
  );
});

// The pairwise composers take hook FUNCTIONS, not result values. Wrap a fixed
// result into a hook so both sides of the parity assertion are the same shape.
type Hook<C> = (ctx: C) => ToolCallBlockResult | undefined;
function hookFor<C>(
  result: ToolCallBlockResult | undefined,
): Hook<C> | undefined {
  return result === undefined ? undefined : () => result;
}

test("parity with composeBeforeToolExecute on all four shapes", () => {
  const a = block("A");
  const b = block("B");
  const cases: Array<
    [
      BeforeToolExecuteContext,
      ToolCallBlockResult | undefined,
      ToolCallBlockResult | undefined,
    ]
  > = [
    [{} as BeforeToolExecuteContext, undefined, undefined],
    [{} as BeforeToolExecuteContext, a, undefined],
    [{} as BeforeToolExecuteContext, undefined, b],
    [{} as BeforeToolExecuteContext, a, b],
  ];
  for (const [ctx, first, second] of cases) {
    const composedFn = composeBeforeToolExecute(
      hookFor<BeforeToolExecuteContext>(first),
      hookFor<BeforeToolExecuteContext>(second),
    );
    const composed = composedFn === undefined ? undefined : composedFn(ctx);
    const chained = HookChain.empty<
      BeforeToolExecuteContext,
      ToolCallBlockResult
    >()
      .with(node<BeforeToolExecuteContext>("first", KERNEL_RANK, first))
      .with(node<BeforeToolExecuteContext>("second", CONTRIBUTED_RANK, second))
      .compile(isBlocking)(ctx);
    assert.equal(
      chained,
      composed,
      `mismatch for ${JSON.stringify([!!first, !!second])}`,
    );
  }
});

test("parity with composeBeforeToolCall (factory) on all four shapes", () => {
  const a = block("A");
  const b = block("B");
  const cases: Array<
    [
      BeforeToolCallContext,
      ToolCallBlockResult | undefined,
      ToolCallBlockResult | undefined,
    ]
  > = [
    [{} as BeforeToolCallContext, undefined, undefined],
    [{} as BeforeToolCallContext, a, undefined],
    [{} as BeforeToolCallContext, undefined, b],
    [{} as BeforeToolCallContext, a, b],
  ];
  for (const [ctx, first, second] of cases) {
    const composedFn = composeBeforeToolCall(
      hookFor<BeforeToolCallContext>(first),
      hookFor<BeforeToolCallContext>(second),
    );
    const composed = composedFn === undefined ? undefined : composedFn(ctx);
    const chained = HookChain.empty<
      BeforeToolCallContext,
      ToolCallBlockResult
    >()
      .with(node<BeforeToolCallContext>("first", KERNEL_RANK, first))
      .with(node<BeforeToolCallContext>("second", CONTRIBUTED_RANK, second))
      .compile(isBlocking)(ctx);
    assert.equal(chained, composed);
  }
});

test("HookScope releases only its own nodes in reverse", () => {
  const scope = HookScope.create([
    HOOK_CHAIN_BEFORE_CALL,
    HOOK_CHAIN_BEFORE_EXECUTE,
  ]);
  const exec = scope.chain<AnyCtx, ToolCallBlockResult>(
    HOOK_CHAIN_BEFORE_EXECUTE,
  );
  const call = scope.chain<AnyCtx, ToolCallBlockResult>(HOOK_CHAIN_BEFORE_CALL);
  // Kernel node installed outside the tracked contribution set.
  scope.installKernel(
    HOOK_CHAIN_BEFORE_EXECUTE,
    node<AnyCtx>("fence", KERNEL_RANK, undefined),
  );

  exec.contribute(node<AnyCtx>("extra", CONTRIBUTED_RANK, undefined));
  call.contribute(node<AnyCtx>("policy", CONTRIBUTED_RANK, undefined));
  assert.deepEqual(exec.ids(), ["fence", "extra"]);

  scope.release();
  assert.equal(scope.released, true);
  assert.deepEqual(
    exec.ids(),
    ["fence"],
    "kernel fence survives scope release",
  );
  assert.equal(call.ids().length, 0);
  // Idempotent + no contributions after release.
  scope.release();
  assert.throws(
    () => call.contribute(node<AnyCtx>("late", CONTRIBUTED_RANK, undefined)),
    /already released/,
  );
});

test("unknown chain name is rejected", () => {
  const scope = HookScope.create([]);
  assert.throws(() => scope.chain("nope"), /unknown hook chain/);
});
