import {
  createPlanToolResult,
  type PlanStep,
  type Registry,
  type TaskPlan,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";
import type { RegistryContribution } from "./contribution.ts";
import type { Context } from "@deepseek-ai/cordis";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";

/** Stable id of the compiled-in plan tool plugin. */
export const PLAN_PLUGIN_ID = "builtin:plan-tool";

/** Management projection of the compiled-in plan capability. */
export const PLAN_PLUGIN = {
  id: PLAN_PLUGIN_ID,
  contributes: ["tools"] as const,
  reason: "settings.json enablePlanTool",
} as const;

/** The plan tool as a named, reversible registry contribution. */
export const PLAN_TOOL_CONTRIBUTION: RegistryContribution = {
  id: PLAN_PLUGIN_ID,
  register(registry: Registry): void {
    registry.register(new PlanTool(registry));
  },
  release(registry: Registry): void {
    registry.remove("plan");
  },
};

export const name = PLAN_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the plan capability as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: PLAN_PLUGIN_ID,
      contributes: ["tools"],
      reason: PLAN_PLUGIN.reason,
      registryContributions: () => [PLAN_TOOL_CONTRIBUTION],
    }),
  );
}

/** Publishes a structured task plan for UI and audit surfaces. */
export class PlanTool implements Tool {
  // The registry argument is retained for parity with the Go constructor.
  constructor(_r: Registry) {}

  name(): string {
    return "plan";
  }

  description(): string {
    return "Publish or update a structured task plan with step statuses.";
  }

  promptSnippet(): string {
    return "Publish a visible task plan with pending, running, done, or failed steps";
  }

  promptGuidelines(): string[] {
    return [
      "Use plan before making code changes for multi-step tasks.",
      "Update plan step statuses as work progresses.",
      "Keep plan steps concise and actionable.",
    ];
  }

  parameters(): unknown {
    return {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short title for the current task plan",
        },
        steps: {
          type: "array",
          description: "Ordered task steps with statuses",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Concise step description",
              },
              status: {
                type: "string",
                enum: ["pending", "running", "done", "failed"],
                description: "Current step status",
              },
            },
            required: ["title", "status"],
          },
        },
        note: {
          type: "string",
          description:
            "Optional short note about risks, blockers, or next action",
        },
      },
      required: ["steps"],
    };
  }

  execute(_ctx: ToolContext, params: Record<string, unknown>): ToolResult {
    const title =
      typeof params["title"] === "string" ? (params["title"] as string) : "";
    const note =
      typeof params["note"] === "string" ? (params["note"] as string) : "";
    const stepsRaw = params["steps"];
    if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
      throw new Error("steps array is required and must not be empty");
    }

    const plan: TaskPlan = {
      title: title.trim(),
      note: note.trim(),
      steps: [],
    };
    for (let i = 0; i < stepsRaw.length; i++) {
      const raw = stepsRaw[i];
      if (typeof raw !== "object" || raw === null) {
        throw new Error(`step ${i}: invalid step format`);
      }
      const m = raw as Record<string, unknown>;
      const stepTitle =
        typeof m["title"] === "string" ? (m["title"] as string).trim() : "";
      if (stepTitle === "") {
        throw new Error(`step ${i}: title is required`);
      }
      const statusRaw =
        typeof m["status"] === "string" ? (m["status"] as string) : "";
      const status = normalizePlanStatus(statusRaw);
      if (status === "") {
        throw new Error(
          `step ${i}: status must be pending, running, done, or failed`,
        );
      }
      const step: PlanStep = { title: stepTitle, status };
      plan.steps.push(step);
    }

    return createPlanToolResult(formatTaskPlan(plan), plan);
  }
}

function normalizePlanStatus(status: string): string {
  const s = status.trim().toLowerCase();
  switch (s) {
    case "pending":
    case "running":
    case "done":
    case "failed":
      return s;
    default:
      return "";
  }
}

function formatTaskPlan(plan: TaskPlan | null): string {
  if (!plan) return "Plan updated.";
  let sb = "";
  if (plan.title !== "") {
    sb += `Plan: ${plan.title}\n`;
  } else {
    sb += "Plan updated:\n";
  }
  for (const step of plan.steps) {
    sb += `- [${step.status}] ${step.title}\n`;
  }
  if (plan.note !== "") {
    sb += `Note: ${plan.note}`;
  }
  return sb.replace(/\n+$/, "");
}
