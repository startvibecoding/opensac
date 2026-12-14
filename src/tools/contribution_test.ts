// Tests for the named, reversible registry contribution door (P1d).
//
// The properties the plugin seam depends on: deterministic install order,
// stable identity (no silent duplicate tools), and a release that removes
// exactly one contributor's tools in reverse registration order.

import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  installRegistryContributions,
  orderedContributions,
  type RegistryContribution,
  RegistryContributionScope,
} from "./contribution.ts";
import { createRegistry, type Registry } from "./tool.ts";
import { test } from "#testing";

function newRegistry(): Registry {
  return createRegistry(nodeRuntime.makeTempDirSync(), undefined);
}

function tool(name: string): import("./tool.ts").Tool {
  return {
    name: () => name,
    description: () => "",
    promptSnippet: () => "",
    promptGuidelines: () => [],
    parameters: () => ({}),
    execute: () => ({ output: "" }),
  } as unknown as import("./tool.ts").Tool;
}

function contribution(
  id: string,
  names: string[],
  order?: number,
): RegistryContribution {
  return {
    id,
    ...(order === undefined ? {} : { order }),
    register(registry: Registry): void {
      for (const name of names) registry.register(tool(name));
    },
    release(registry: Registry): void {
      for (const name of names) registry.remove(name);
    },
  };
}

test("contributions apply in order then declaration order", () => {
  const registry = newRegistry();
  const scope = installRegistryContributions(registry, [
    contribution("late", ["late"], 1),
    contribution("early", ["early"], -1),
    contribution("tie-a", ["tie-a"]),
    contribution("tie-b", ["tie-b"]),
  ]);
  assertEquals(scope.ids(), ["early", "tie-a", "tie-b", "late"]);
  assert(registry.get("early") !== undefined);
  assert(registry.get("late") !== undefined);
  assert(registry.get("tie-a") !== undefined);
  assert(registry.get("tie-b") !== undefined);
});

test("orderedContributions never mutates its input", () => {
  const input = [contribution("b", ["b"]), contribution("a", ["a"], -1)];
  const ordered = orderedContributions(input);
  assertEquals(
    ordered.map((entry) => entry.id),
    ["a", "b"],
  );
  assertEquals(
    input.map((entry) => entry.id),
    ["b", "a"],
    "the caller's array must keep its order",
  );
  assertEquals(orderedContributions(undefined), []);
});

test("duplicate contribution id is rejected", () => {
  const registry = newRegistry();
  const scope = RegistryContributionScope.create(registry);
  scope.contribute(contribution("dup", ["one"]));
  assertThrows(
    () => scope.contribute(contribution("dup", ["two"])),
    Error,
    "duplicate registry contribution id: dup",
  );
  assertEquals(scope.ids(), ["dup"]);
});

test("release removes exactly this scope's tools in reverse order", () => {
  const registry = newRegistry();
  const foreign = contribution("foreign", ["kept"]);
  foreign.register(registry);
  const scope = RegistryContributionScope.create(registry);
  const removed: string[] = [];
  const tracked = (id: string, names: string[]): RegistryContribution => {
    const base = contribution(id, names);
    return {
      id,
      register: base.register,
      release(reg: Registry): void {
        for (const name of names) removed.push(name);
        base.release(reg);
      },
    };
  };
  scope.contribute(tracked("first", ["a", "b"]));
  scope.contribute(tracked("second", ["c"]));
  scope.release();
  assertEquals(removed, ["c", "a", "b"], "release runs in reverse order");
  assert(registry.get("kept") !== undefined, "foreign tools must survive");
  assert(registry.get("a") === undefined);
  assert(registry.get("b") === undefined);
  assert(registry.get("c") === undefined);
  // Idempotent, and no registration after release.
  scope.release();
  assertEquals(removed, ["c", "a", "b"]);
  assertEquals(scope.released, true);
  assertThrows(
    () => scope.contribute(contribution("late", ["late"])),
    Error,
    "already released",
  );
});

test("installRegistryContributions tolerates an empty list", () => {
  const registry = newRegistry();
  const scope = installRegistryContributions(registry, undefined);
  assertEquals(scope.ids(), []);
  scope.release();
});
