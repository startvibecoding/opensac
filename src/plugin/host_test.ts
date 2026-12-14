// The Cordis plugin host owns plugin lifecycle. These tests prove the
// integration contract OpenSAC relies on: a plugin's hook contribution is
// active only while its fiber is active, kernel nodes survive plugin teardown,
// and disposing the host unloads every mounted plugin.

import { assert, assertEquals } from "../compat/assert.ts";
import {
  CONTRIBUTED_RANK,
  createPluginHost,
  HOOK_CHAIN_BEFORE_CALL,
  KERNEL_RANK,
  type HookNode,
} from "./mod.ts";
import { test } from "#testing";

interface TestCtx {
  value: string;
}

interface TestRes {
  block: boolean;
  text: string;
}

function pluginNode(
  id: string,
  rank: number,
  text: string,
): HookNode<TestCtx, TestRes> {
  return {
    id,
    rank,
    run: () => ({ block: false, text }),
  };
}

function hookPlugin(id: string, text: string) {
  const node = pluginNode(id, CONTRIBUTED_RANK, text);
  return {
    name: `test/${id}`,
    inject: ["opensacHooks"],
    apply: (ctx: import("@deepseek-ai/cordis").Context) => {
      ctx.effect(() =>
        ctx.opensacHooks.contribute(HOOK_CHAIN_BEFORE_CALL, node),
      );
    },
  } as const;
}

test("plugin contribution is removed when its fiber unloads", async () => {
  const host = createPluginHost();
  await host.ready();
  const chain = host.hooks.chain<TestCtx, TestRes>(HOOK_CHAIN_BEFORE_CALL);
  assertEquals(chain.ids(), []);

  const fiber = host.use(hookPlugin("contributed", "hello"));
  await fiber;
  assertEquals(chain.ids(), ["contributed"]);
  const hook = chain.compile((r) => r.block);
  assertEquals(hook({ value: "x" })?.text, "hello");

  await fiber.dispose();
  assertEquals(chain.ids(), []);
  const afterDispose = chain.compile((r) => r.block);
  assertEquals(afterDispose({ value: "x" }), undefined);
  await host.dispose();
});

test("kernel nodes survive plugin unload", async () => {
  const host = createPluginHost();
  await host.ready();
  host.hooks.installKernel(
    HOOK_CHAIN_BEFORE_CALL,
    pluginNode("kernel", KERNEL_RANK, "kernel"),
  );
  const chain = host.hooks.chain<TestCtx, TestRes>(HOOK_CHAIN_BEFORE_CALL);
  assertEquals(chain.ids(), ["kernel"]);

  const fiber = host.use(hookPlugin("plugin", "plugin"));
  await fiber;
  assertEquals(chain.ids(), ["kernel", "plugin"]);

  await fiber.dispose();
  assertEquals(chain.ids(), ["kernel"]);
  await host.dispose();
});

test("host disposal unloads plugins that inject the hooks service", async () => {
  const host = createPluginHost();
  await host.ready();
  const chain = host.hooks.chain<TestCtx, TestRes>(HOOK_CHAIN_BEFORE_CALL);

  const first = host.use(hookPlugin("one", "one"));
  const second = host.use(hookPlugin("two", "two"));
  await Promise.all([first, second]);
  assertEquals(chain.ids(), ["one", "two"]);

  await host.dispose();
  assertEquals(chain.ids(), []);
});

test("plugins stay pending when a required service is missing", async () => {
  let applied = false;
  const host = createPluginHost();
  await host.ready();
  const fiber = host.use({
    name: "test/pending",
    inject: ["missingService"],
    apply: () => {
      applied = true;
    },
  });
  await fiber;
  assert(!applied);

  host.ctx.provide("missingService", { ok: true });
  await fiber;
  assert(applied);
  await host.dispose();
});
