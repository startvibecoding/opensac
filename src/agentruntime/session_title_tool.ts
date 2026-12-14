// The only writable capability of the transient title subagent. It captures a
// normalized title in memory; the Runtime persists the value only after the
// subagent finishes successfully, so the subagent itself never writes session
// entries or transcript content.

import { normalizeTitle } from "../ai/title/title.ts";
import {
  createTextToolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../tools/tool.ts";

export const sessionTitleToolName = "set_title";

export class SessionTitleTool implements Tool {
  #title = "";
  #set = false;

  name(): string {
    return sessionTitleToolName;
  }

  description(): string {
    return "Set the concise display title for the current conversation. Call this exactly once with the final title.";
  }

  promptSnippet(): string {
    return "Set the final conversation title";
  }

  promptGuidelines(): string[] {
    return [
      "Use set_title exactly once after deciding the final concise title.",
      "Do not return the title only as assistant text; set_title is the required output channel.",
    ];
  }

  parameters(): unknown {
    return {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Concise plain-text conversation title in the user's language",
        },
      },
      required: ["title"],
    };
  }

  execute(_ctx: ToolContext, params: Record<string, unknown>): ToolResult {
    const raw = typeof params["title"] === "string" ? params["title"] : "";
    const name = normalizeTitle(raw);
    if (name === "") throw new Error("title is required");
    if (this.#set) return createTextToolResult("Title already set.");
    this.#title = name.trim();
    this.#set = true;
    return createTextToolResult("Title set.");
  }

  value(): [string, boolean] {
    return [this.#title, this.#set];
  }
}
