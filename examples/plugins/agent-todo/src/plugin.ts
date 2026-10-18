// Pilot plugin: a per-session task list.
//
// It is a pure tool contributor — no database, no provider, no loop changes —
// which is the shape the proposal asks a pilot to prove (§8: "优先挑不需要碰
// loop 与持久化的纯工具贡献者"). The list lives in this process, so it is scoped
// to the host that loaded it and disappears with it; that is deliberate for a
// pilot, and documented in the README.

import type { ExternalTool, PluginContext } from "opensac/sdk/plugin";

interface Task {
  id: number;
  text: string;
  done: boolean;
}

const tasks: Task[] = [];
let nextId = 1;

function add(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "todo: text is required";
  tasks.push({ id: nextId, text: trimmed, done: false });
  nextId += 1;
  return `added #${nextId - 1}: ${trimmed}`;
}

function list(): string {
  if (tasks.length === 0) return "todo: (empty)";
  return tasks
    .map((task) => `#${task.id} [${task.done ? "x" : " "}] ${task.text}`)
    .join("\n");
}

function done(id: number): string {
  const task = tasks.find((candidate) => candidate.id === id);
  if (task === undefined) return `todo: no task #${id}`;
  task.done = true;
  return `done #${task.id}: ${task.text}`;
}

const todoTool: ExternalTool = {
  name: () => "todo",
  description: () =>
    "Manage a per-session task list: add a task, list tasks, mark one done.",
  parameters: () =>
    new TextEncoder().encode(
      JSON.stringify({
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "list", "done"] },
          text: { type: "string", description: "Task text for `add`." },
          id: { type: "number", description: "Task id for `done`." },
        },
        required: ["action"],
      }),
    ),
  execute: async (params) => {
    const action = typeof params["action"] === "string" ? params["action"] : "";
    switch (action) {
      case "add":
        return {
          text: add(typeof params["text"] === "string" ? params["text"] : ""),
        };
      case "list":
        return { text: list() };
      case "done":
        return {
          text: done(typeof params["id"] === "number" ? params["id"] : 0),
        };
      default:
        return {
          text: `todo: unknown action ${JSON.stringify(action)}`,
          isError: true,
        };
    }
  },
};

/** Registers the task-list tool. */
export function register(ctx: PluginContext): void {
  ctx.tools.contribute({ id: "tasks", tools: () => [todoTool] });
}

/** Exported for the plugin's own contract test. */
export const todoState = { tasks, add, list, done };
