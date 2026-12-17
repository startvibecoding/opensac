// Isolated single-submission turn policy shared by transient roles that must
// answer through exactly one private tool (compaction checkpoints and the
// independent approval reviewer). Agent Core owns the validation and
// success-stops-the-run behavior; the Runtime only supplies the tool name.

import { isOutputTruncationReason } from "./agent_support.ts";
import type {
  IsolatedTurnPolicy,
  LoopTurn,
  TurnRejection,
} from "./isolated_turn.ts";
import type { Model, ToolCallBlock } from "../provider/types.ts";

/** Builds the isolated turn policy that accepts one named submission tool. */
export function requireSingleSubmissionPolicy(
  name: string,
  prompt: string,
  model: Model | undefined,
): IsolatedTurnPolicy {
  return {
    prompt,
    prepare: (turn: LoopTurn) => {
      turn.options = {
        ...(turn.options ?? {}),
        suppressConversation: true,
        ...(model === undefined ||
        model.compat === undefined ||
        model.compat.supportsToolChoice === undefined ||
        model.compat.supportsToolChoice === true
          ? { toolChoice: { type: "required" } }
          : {}),
      };
      return undefined;
    },
    validate: (
      turn: LoopTurn,
      calls: ToolCallBlock[],
      hosted: boolean,
      stopReason: string,
    ): TurnRejection | undefined => {
      if (
        hosted ||
        isOutputTruncationReason(stopReason) ||
        calls.length !== 1 ||
        calls[0].name !== name ||
        turn.tools.length !== 1 ||
        turn.tools[0].name !== name
      ) {
        return {
          reason: "invalid_submission",
          error: new Error(`expected exactly one ${name} call`),
        };
      }
      return undefined;
    },
  };
}

/** Reports whether one successful submission ended the isolated run. */
export function singleSubmissionStop(turn: {
  toolResults: import("../provider/types.ts").Message[];
}): boolean {
  return turn.toolResults.length === 1 && turn.toolResults[0].isError !== true;
}
