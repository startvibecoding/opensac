// Tests for the ACP named tool contributions (P1d).
//
// ACP installed its interactive tools through one anonymous mutator; each group
// is now a named contribution with the exact inverse of what it registers. The
// tests pin the install set per capability combination and prove that releasing
// the scope removes exactly those tools and nothing else.

import { assert, assertEquals } from "../compat/assert.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import type { AgentManager } from "../agent/mod.ts";
import {
  acpToolContributions,
  DELEGATE_TOOL_NAME,
  installACPToolContributions,
  WORKFLOW_TOOL_NAMES,
} from "./tool_contributions.ts";
import { subAgentToolNames } from "../agent/subagent.ts";
import { createRegistry, type Registry } from "../tools/tool.ts";
import { test } from "#testing";

function newRegistry(): Registry {
  return createRegistry(nodeRuntime.makeTempDirSync(), undefined);
}

const noManager = {
  agentMgr: null as AgentManager | null,
  multiAgent: false,
  delegate: false,
  workflows: false,
};

test("question tool is the only manager-less ACP contribution", () => {
  const ids = acpToolContributions(noManager).map((entry) => entry.id);
  assertEquals(ids, ["acp:question-tool"]);
});

test("manager-bound groups follow their historical order", () => {
  const ids = acpToolContributions({
    agentMgr: {} as AgentManager,
    multiAgent: true,
    delegate: true,
    workflows: true,
  }).map((entry) => entry.id);
  assertEquals(ids, [
    "acp:question-tool",
    "acp:subagent-tools",
    "acp:delegate-tool",
    "acp:workflow-tools",
  ]);
});

test("installing then releasing removes exactly the ACP tools", () => {
  const registry = newRegistry();
  const scope = installACPToolContributions(registry, noManager);
  assert(registry.get("question") !== undefined, "question tool must register");
  scope.release();
  assert(
    registry.get("question") === undefined,
    "release must remove the question tool",
  );
});

test("release removes the manager-bound tool groups exactly", () => {
  const registry = newRegistry();
  const scope = installACPToolContributions(registry, {
    agentMgr: {} as AgentManager,
    multiAgent: true,
    delegate: true,
    workflows: true,
  });
  for (const name of ["question", ...subAgentToolNames(), DELEGATE_TOOL_NAME]) {
    assert(registry.get(name) !== undefined, `${name} must register`);
  }
  for (const name of WORKFLOW_TOOL_NAMES) {
    assert(registry.get(name) !== undefined, `${name} must register`);
  }
  // A tool the ACP contributions never registered must survive the release.
  registry.register({
    name: () => "unrelated",
    description: () => "",
    promptSnippet: () => "",
    promptGuidelines: () => [],
    parameters: () => ({}),
    execute: () => ({ output: "" }),
  } as unknown as import("../tools/tool.ts").Tool);

  scope.release();
  for (const name of [
    "question",
    ...subAgentToolNames(),
    DELEGATE_TOOL_NAME,
    ...WORKFLOW_TOOL_NAMES,
  ]) {
    assert(registry.get(name) === undefined, `${name} must be removed`);
  }
  assert(registry.get("unrelated") !== undefined, "foreign tools must survive");
});
