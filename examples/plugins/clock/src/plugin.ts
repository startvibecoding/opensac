// Pilot plugin: a clock the built-in tool set does not have.
//
// The stock registry ships no time tool, and an agent that needs "now" (log
// timestamps, relative durations, deadline reasoning) otherwise has to shell out
// through `bash`. This is a pure tool contributor: no database, no provider, no
// loop change, and the clock is injectable so the plugin's own contract test is
// deterministic.

import type { ExternalTool, PluginContext } from "opensac/sdk/plugin";

/** The clock this plugin reads; tests replace it. */
export const clock = {
  now: (): Date => new Date(),
};

/** ISO-8601 in UTC, plus a Unix-seconds field agents can reason about. */
function nowText(): string {
  const moment = clock.now();
  return JSON.stringify({
    iso: moment.toISOString(),
    unixSeconds: Math.floor(moment.getTime() / 1000),
    timezone: "UTC",
  });
}

/** The duration between two ISO-8601 instants, in whole seconds. */
function durationText(from: string, to: string): string {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return JSON.stringify({ error: "both instants must be ISO-8601" });
  }
  return JSON.stringify({ seconds: Math.floor((end - start) / 1000) });
}

const clockTool: ExternalTool = {
  name: () => "clock",
  description: () =>
    "Read the current time (UTC) or the duration between two ISO-8601 instants.",
  parameters: () =>
    new TextEncoder().encode(
      JSON.stringify({
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["now", "duration"],
            description:
              "`now` reads the clock; `duration` subtracts two instants.",
          },
          from: {
            type: "string",
            description: "Start instant for `duration`.",
          },
          to: { type: "string", description: "End instant for `duration`." },
        },
        required: ["action"],
      }),
    ),
  execute: async (params) => {
    const action = typeof params["action"] === "string" ? params["action"] : "";
    if (action === "now") return { text: nowText() };
    if (action === "duration") {
      const from = typeof params["from"] === "string" ? params["from"] : "";
      const to = typeof params["to"] === "string" ? params["to"] : "";
      const text = durationText(from, to);
      return { text, isError: text.includes('"error"') };
    }
    return {
      text: `clock: unknown action ${JSON.stringify(action)}`,
      isError: true,
    };
  },
};

/** Registers the clock tool. */
export function register(ctx: PluginContext): void {
  ctx.tools.contribute({ id: "clock", tools: () => [clockTool] });
}
