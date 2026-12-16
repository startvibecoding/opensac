// Isolated turn policy for bounded internal sub-agent loops.
//
// The compression checkpoint/reader child is an ordinary Agent loop, but its
// turn policy is isolated: it owns the prompt and tool list for that child,
// may rewrite the request on later turns, and validates each response before
// it can become durable history. The parent Agent never inherits the policy.

import {
  type Message,
  type ResponseOptions,
  type ToolCallBlock,
  type ToolDefinition,
} from "../provider/types.ts";

/** One turn context handed to an isolated policy. */
export interface LoopTurn {
  index: number;
  remaining: number;
  sessionContext?: Message;
  tools: ToolDefinition[];
  options?: ResponseOptions;
  policy?: IsolatedTurnPolicy;
  /** Mutable status owned by a checkpoint tool, rendered by its next prepare. */
  notice?: string;
}

/** Result of rejecting one provider turn before it enters history. */
export interface TurnRejection {
  /** Feedback injected as a system-injected user message and retried. */
  feedback?: string;
  /** Terminal stop reason when `error` is set. */
  reason?: string;
  /** Terminal error; when absent the loop retries the turn. */
  error?: Error;
}

/** Policy applied to every turn of an isolated child run. */
export interface IsolatedTurnPolicy {
  prompt: string;
  prepare?: (turn: LoopTurn) => Message[] | undefined;
  validate?: (
    turn: LoopTurn,
    calls: ToolCallBlock[],
    hosted: boolean,
    stopReason: string,
  ) => TurnRejection | undefined;
}
