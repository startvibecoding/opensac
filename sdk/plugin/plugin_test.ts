// The public plugin SDK must stay independent of `src/` while exposing the
// Cordis primitives and the stable OpenSAC hook service contract.

import assert from "node:assert/strict";
import {
  CONTRIBUTED_RANK,
  Context,
  HOOK_CHAIN_AFTER_CALL,
  HOOK_CHAIN_BEFORE_CALL,
  HOOK_CHAIN_BEFORE_EXECUTE,
  KERNEL_RANK,
  OPEN_SAC_HOOKS_SERVICE,
  type HookNode,
} from "./mod.ts";
import { test } from "#testing";

interface TestCtx {
  value: string;
}
interface TestRes {
  block: boolean;
}

test("plugin SDK exports stable chain and service names", () => {
  assert.equal(OPEN_SAC_HOOKS_SERVICE, "opensacHooks");
  assert.equal(HOOK_CHAIN_BEFORE_CALL, "beforeToolCall");
  assert.equal(HOOK_CHAIN_BEFORE_EXECUTE, "beforeToolExecute");
  assert.equal(HOOK_CHAIN_AFTER_CALL, "afterToolCall");
  assert.equal(KERNEL_RANK, 0);
  assert.equal(CONTRIBUTED_RANK, 1000);
});

test("a plugin can provide and look up the namespaced hooks service", () => {
  const ctx = new Context();
  const nodes: HookNode<TestCtx, TestRes>[] = [];
  const service = {
    chain: () => ({
      name: "beforeToolCall",
      ids: () => nodes.map((node) => node.id),
      compile: () => () => undefined,
    }),
    contribute: (name: string, node: HookNode<TestCtx, TestRes>) => {
      assert.equal(name, HOOK_CHAIN_BEFORE_CALL);
      nodes.push(node);
      return () => {
        const index = nodes.indexOf(node);
        if (index >= 0) nodes.splice(index, 1);
      };
    },
  };
  ctx.provide(OPEN_SAC_HOOKS_SERVICE, service);
  assert.strictEqual(ctx.get(OPEN_SAC_HOOKS_SERVICE) as unknown, service);
});
