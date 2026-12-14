// Tests for the host-side plugin hook guards (proposal §6.5).
//
// The load-bearing property is that a plugin bug can only ever make a hook a
// no-op: it can never relax a kernel decision, never block a safe call, and
// never fail the Run. Each guard is asserted through the node the host actually
// installs, so the wiring cannot drift away from the behavior.

import { assertEquals, assert, assertThrows } from "../../compat/assert.ts";
import { test } from "#testing";
import type { ToolCallBlockResult } from "../../agent/mod.ts";
import type {
  PluginBlockResult,
  PluginHookNode,
} from "../../../sdk/plugin/types.ts";
import { parsePluginManifest } from "./manifest.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  guardPluginHookNode,
  PLUGIN_HOOK_CONTEXT_MAX_CHARS,
  PLUGIN_HOOK_RESULT_MAX_CHARS,
  PLUGIN_HOOK_TIMEOUT_MS,
  resolvePluginGuardPolicy,
  type PluginHookFault,
} from "./guard.ts";
import { PluginLoader } from "./plugin_loader.ts";

/** One internal hook context, shaped like the Agent's beforeToolCall input. */
function hookContext(toolName: string, args: Record<string, unknown>): unknown {
  return { toolCall: { name: toolName }, args };
}

/** Installs one guarded node and returns it with its recorded faults. */
function guarded(
  node: PluginHookNode,
  policy: Parameters<typeof resolvePluginGuardPolicy>[0] = {},
  onFault?: (fault: PluginHookFault) => void,
): {
  run: (ctx: unknown) => ToolCallBlockResult | undefined;
  faults: PluginHookFault[];
} {
  const faults: PluginHookFault[] = [];
  const resolved = resolvePluginGuardPolicy(policy, (fault) => {
    faults.push(fault);
    onFault?.(fault);
  });
  const wrapped = guardPluginHookNode("acme.probe", node, resolved);
  // The chain erases the context type to `never`; a guarded node is invoked with
  // the internal hook context, exactly as the chain does.
  return {
    run: wrapped.run as (ctx: unknown) => ToolCallBlockResult | undefined,
    faults,
  };
}

test("the policy defaults are the documented §6.5 invariants", () => {
  const policy = resolvePluginGuardPolicy();
  assertEquals(policy.hookTimeoutMs, PLUGIN_HOOK_TIMEOUT_MS);
  assertEquals(policy.hookResultMaxChars, PLUGIN_HOOK_RESULT_MAX_CHARS);
  assertEquals(policy.hookContextMaxChars, PLUGIN_HOOK_CONTEXT_MAX_CHARS);
});

test("settings tighten or disable each guard independently", () => {
  const tightened = resolvePluginGuardPolicy({
    pluginPolicy: {
      hookTimeoutMs: 50,
      hookResultMaxChars: 10,
      hookContextMaxChars: 20,
    },
  });
  assertEquals(tightened.hookTimeoutMs, 50);
  assertEquals(tightened.hookResultMaxChars, 10);
  assertEquals(tightened.hookContextMaxChars, 20);
  const disabled = resolvePluginGuardPolicy({
    pluginPolicy: { hookTimeoutMs: -1, hookResultMaxChars: -1 },
  });
  assertEquals(disabled.hookTimeoutMs, 0);
  assertEquals(disabled.hookResultMaxChars, 0);
  // An unset or malformed field keeps the product default.
  const partial = resolvePluginGuardPolicy({
    pluginPolicy: { hookTimeoutMs: Number.NaN },
  });
  assertEquals(partial.hookTimeoutMs, PLUGIN_HOOK_TIMEOUT_MS);
});

test("a well-behaved node still blocks, with its reason intact", () => {
  const { run, faults } = guarded({
    id: "deny-writes",
    run: () => ({ block: true, reason: "no writes here" }),
  });
  assertEquals(run(hookContext("write", { path: "a.txt" })), {
    block: true,
    reason: "no writes here",
  });
  assertEquals(faults, []);
});

test("the projected context is frozen, so a plugin cannot mutate the Agent's args", () => {
  let seen: Record<string, unknown> | undefined;
  const { run, faults } = guarded({
    id: "inspect",
    run: (ctx) => {
      seen = ctx.args;
      return undefined;
    },
  });
  run(hookContext("bash", { command: "echo hi" }));
  assert(seen !== undefined);
  assertEquals(Object.isFrozen(seen), true);
  assertThrows(() => {
    (seen as Record<string, unknown>).command = "rm -rf /";
  });
  // The Agent's own arguments are untouched by the attempt.
  const args = { command: "echo hi" };
  run(hookContext("bash", args));
  assertEquals(args.command, "echo hi");
  assertEquals(faults.length, 0);
});

test("a throwing hook is a recorded no-op, not a Run failure", () => {
  const { run, faults } = guarded({
    id: "explodes",
    run: () => {
      throw new Error("plugin bug");
    },
  });
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(faults.length, 1);
  assertEquals(faults[0].reason, "hook threw: plugin bug");
});

test("a malformed decision is dropped instead of escaping into the Agent", () => {
  for (const bad of [
    { block: "yes" } as unknown as PluginBlockResult,
    "deny" as unknown as PluginBlockResult,
  ]) {
    const { run, faults } = guarded({ id: "malformed", run: () => bad });
    assertEquals(run(hookContext("bash", {})), undefined);
    assertEquals(faults.length, 1);
  }
});

test("a block without a reason is coerced, not dropped", () => {
  const { run, faults } = guarded({
    id: "terse",
    run: () => ({ block: true }) as unknown as PluginBlockResult,
  });
  assertEquals(run(hookContext("bash", {})), { block: true, reason: "" });
  assertEquals(faults, []);
});

test("an oversized context is not handed to the hook at all", () => {
  let called = false;
  const { run, faults } = guarded(
    {
      id: "big",
      run: () => {
        called = true;
        return undefined;
      },
    },
    { pluginPolicy: { hookContextMaxChars: 32 } },
  );
  assertEquals(run(hookContext("write", { path: "x".repeat(500) })), undefined);
  assertEquals(called, false);
  assertEquals(faults.length, 1);
  assert(faults[0].reason.includes("hook context exceeds 32 characters"));
});

test("an oversized result is dropped, and a repeated one is not", () => {
  const { run, faults } = guarded(
    { id: "loud", run: () => ({ block: true, reason: "y".repeat(500) }) },
    { pluginPolicy: { hookResultMaxChars: 16 } },
  );
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(faults.length, 1);
  assert(faults[0].reason.includes("hook result exceeds 16 characters"));
});

test("an async hook is quarantined instead of deciding after the fact", () => {
  let calls = 0;
  const { run, faults } = guarded({
    id: "async",
    run: () => {
      calls++;
      return Promise.resolve({
        block: true,
        reason: "late",
      }) as unknown as PluginBlockResult;
    },
  });
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(faults.length, 1);
  assert(faults[0].reason.includes("promise"));
  // Quarantined: the node does not run again for this host.
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(calls, 1);
});

test("a node over its execution budget is quarantined after the fact", () => {
  // The budget is measured, not enforced mid-call: a synchronous loop cannot be
  // interrupted in-process (proposal §11 risk 1). What the guard guarantees is
  // that the fault is recorded and the node never runs again.
  let calls = 0;
  const { run, faults } = guarded(
    {
      id: "slow",
      run: () => {
        calls++;
        // A real busy wait is not needed: the measured cost only has to exceed
        // the configured budget once.
        const until = Date.now() + 20;
        while (Date.now() < until) {
          // spin
        }
        return undefined;
      },
    },
    { pluginPolicy: { hookTimeoutMs: 1 } },
  );
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(faults.length, 1);
  assert(faults[0].reason.includes("execution budget"));
  assertEquals(faults[0].elapsedMs !== undefined, true);
  assertEquals(run(hookContext("bash", {})), undefined);
  assertEquals(calls, 1);
});

test("a faulting plugin hook degrades to a no-op inside the host", async () => {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-plugin-guard-" });
  const entry = join(dir, "plugin.ts");
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@acme/opensac-probe",
        version: "1.0.0",
        type: "module",
        opensac: {
          id: "acme.probe",
          entry: "./plugin.ts",
          apiVersion: 1,
          contributes: ["hooks"],
          hooks: ["beforeToolCall"],
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    entry,
    [
      "let calls = 0;",
      "export function register(ctx) {",
      "  ctx.hooks.contribute('beforeToolCall', {",
      "    id: 'probe',",
      "    run: () => {",
      "      calls += 1;",
      "      throw new Error('plugin bug');",
      "    },",
      "  });",
      "  globalThis.__probeCalls = () => calls;",
      "}",
    ].join("\n"),
  );
  const faults: PluginHookFault[] = [];
  const host = new PluginLoader({
    isTrusted: () => true,
    guard: resolvePluginGuardPolicy(undefined, (fault) => faults.push(fault)),
  });
  try {
    const plugin = await host.load({
      id: "acme.probe",
      dir,
      entry,
      manifest: parsePluginManifest({
        id: "acme.probe",
        entry: "./plugin.ts",
        apiVersion: 1,
        contributes: ["hooks"],
        hooks: ["beforeToolCall"],
      }),
      source: "project",
    });
    assertEquals(plugin.state, "active", plugin.reason);
    const nodes = host.hookNodes("beforeToolCall");
    assertEquals(nodes.length, 1);
    const run = nodes[0].run as (
      ctx: unknown,
    ) => ToolCallBlockResult | undefined;
    // Every invocation is a recorded no-op: the Run is never failed by it.
    assertEquals(run(hookContext("bash", {})), undefined);
    assertEquals(run(hookContext("bash", {})), undefined);
    assertEquals(faults.length, 2);
    assertEquals(faults[0].pluginId, "acme.probe");
    // The plugin's own code really ran twice: this is isolation, not a stub.
    assertEquals(
      (globalThis as unknown as { __probeCalls: () => number }).__probeCalls(),
      2,
    );
  } finally {
    await host.shutdown();
    delete (globalThis as unknown as { __probeCalls?: () => number })
      .__probeCalls;
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
