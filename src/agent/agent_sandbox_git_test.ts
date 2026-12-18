import { assertEquals } from "../compat/assert.ts";
import { runtime } from "../platform/runtime.ts";
import {
  type ChatParams,
  type Model,
  streamDone,
  type StreamEvent,
  streamStart,
  streamToolCall,
  streamTextDelta,
} from "../provider/types.ts";
import { type Provider } from "../provider/provider.ts";
import { gitScopeFromContext } from "../sandbox/git.ts";
import { Level, type Sandbox } from "../sandbox/sandbox.ts";
import { sandboxBashApproval } from "../agentruntime/tool_policy.ts";
import {
  createRegistry,
  createTextToolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../tools/tool.ts";
import { createAgentWithLoopConfig } from "./agent.ts";
import { EVENT_TOOL_EXECUTION_END, EVENT_RUN_FINISHED } from "./events.ts";
import { test } from "#testing";

function scriptedModel(): Model {
  return {
    id: "scripted-model",
    name: "Scripted",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

class ToolThenDoneProvider implements Provider {
  #model = scriptedModel();
  calls = 0;

  async *chat(_params: ChatParams): AsyncIterable<StreamEvent> {
    this.calls += 1;
    if (this.calls === 1) {
      yield { type: streamStart };
      yield {
        type: streamToolCall,
        toolCall: {
          id: "git-call",
          name: "bash",
          arguments: JSON.stringify({
            command: "git add .",
            desc: "Stage changes",
          }),
        },
      };
      yield { type: streamDone, stopReason: "toolUse" };
      return;
    }
    yield { type: streamStart };
    yield { type: streamTextDelta, textDelta: "done" };
    yield { type: streamDone, stopReason: "stop" };
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "mock";
  }

  models(): Model[] {
    return [this.#model];
  }

  getModel(id: string): Model | undefined {
    return id === this.#model.id ? this.#model : undefined;
  }
}

class ScopeCapturingBash implements Tool {
  scopes: string[] = [];

  name(): string {
    return "bash";
  }

  description(): string {
    return "fake bash";
  }

  promptSnippet(): string {
    return "run bash";
  }

  promptGuidelines(): string[] {
    return [];
  }

  parameters(): unknown {
    return { type: "object", properties: {} };
  }

  execute(ctx: ToolContext, _params: Record<string, unknown>): ToolResult {
    this.scopes.push(gitScopeFromContext(ctx.signal));
    return createTextToolResult("ok");
  }
}

function gitSandbox(): Sandbox {
  return {
    wrapCommand: () => ({ program: "false", args: [] }),
    isAvailable: () => true,
    name: () => "stub",
    level: () => Level.Standard,
    gitWriteProtected: () => true,
    gitWriteScope: () => "git-scope",
  };
}

async function runGitInMode(mode: "yolo" | "os") {
  const provider = new ToolThenDoneProvider();
  const model = provider.models()[0];
  const tool = new ScopeCapturingBash();
  const registry = createRegistry(runtime.makeTempDirSync(), gitSandbox());
  registry.register(tool);
  let approvals = 0;
  const agent = createAgentWithLoopConfig(
    {
      id: `git-${mode}`,
      provider,
      model,
      mode,
      runSandbox: gitSandbox(),
      bashApproval: sandboxBashApproval,
      approvalHandler: () => {
        approvals += 1;
        return false;
      },
    },
    registry,
  );
  const events = [];
  for await (const event of agent.run("stage and commit the changes")) {
    events.push(event);
  }
  return { approvals, tool, events };
}

for (const mode of ["yolo", "os"] as const) {
  test(`${mode} auto-grants one-shot Git scope under an explicit sandbox`, async () => {
    const { approvals, tool, events } = await runGitInMode(mode);
    assertEquals(approvals, 0);
    assertEquals(tool.scopes, ["git-scope"]);
    const failed = events.filter(
      (event) =>
        event.type === EVENT_TOOL_EXECUTION_END &&
        event.toolExecutionState === "failed",
    );
    assertEquals(failed.length, 0);
    assertEquals(
      events.some((event) => event.type === EVENT_RUN_FINISHED),
      true,
    );
  });
}
