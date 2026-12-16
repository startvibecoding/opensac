// Adaptive compaction reader and reading-budget sentinel (port of
// internal/context/compaction_reader.go).
//
// The reader exposes conversation history as indexed pages so a compression
// sub-agent can inspect the exact evidence it needs instead of receiving an
// unbounded request. Offsets are UTF-8 byte offsets, matching the Go reader
// and the continuation markers it renders.

import { type Message, type Model } from "../provider/types.ts";
import {
  type TokenEstimator,
  estimateTextTokens,
  genericTokenEstimator,
  resolveTokenEstimator,
} from "./tokenizer.ts";
import { type CompactionSettings } from "./compaction.ts";

/** Reports that the bounded adaptive reading budget is exhausted. */
export class CompactionReadingBudgetError extends Error {
  constructor(message = "compaction reading budget exhausted") {
    super(message);
    this.name = "CompactionReadingBudgetError";
  }
}

interface ReadingEntry {
  role: string;
  label: string;
  text: string;
  /** Highest shown UTF-8 byte offset for a user message. */
  shown: number;
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

function toBytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function fromBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function isContinuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

function textPrefix(text: string, size: number): string {
  const bytes = toBytes(text);
  let length = Math.min(Math.max(0, size), bytes.length);
  while (
    length > 0 &&
    length < bytes.length &&
    isContinuationByte(bytes[length])
  ) {
    length--;
  }
  return fromBytes(bytes.subarray(0, length));
}

function pagePrefix(text: string, tokens: number): string {
  let part = textPrefix(text, 6 * tokens);
  while (estimateTextTokens(part) > tokens) {
    part = textPrefix(part, Math.floor(byteLength(part) / 2));
  }
  return part;
}

function serializeMessageText(message: Message): string {
  let text = message.content ?? "";
  if (message.contents !== undefined && message.contents.length > 0) {
    const parts: string[] = [];
    for (const block of message.contents) {
      switch (block.type) {
        case "text":
          parts.push(block.text ?? "");
          break;
        case "toolCall":
          if (block.toolCall !== undefined) {
            parts.push(
              `[${block.toolCall.name} ${block.toolCall.id}] ${stringifyArguments(
                block.toolCall,
              )}`,
            );
          }
          break;
        case "image":
        case "audio":
        case "video":
          parts.push(`[${block.type}]`);
          break;
      }
    }
    if (parts.length > 0) {
      text = parts.join("\n");
    }
  }
  return text;
}

function stringifyArguments(call: {
  arguments?: unknown;
  invalidArguments?: string;
}): string {
  if (call.invalidArguments !== undefined) return call.invalidArguments;
  const args = call.arguments;
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
}

/** Indexed view over the conversation history for bounded reading. */
export class CompactionReader {
  entries: ReadingEntry[];

  constructor(messages: Message[]) {
    this.entries = messages.map((message) => {
      const text = serializeMessageText(message);
      let label = message.role;
      if ((message.toolName ?? "") !== "") {
        label += ` ${message.toolName}`;
      }
      if (message.isError === true) {
        label += " error";
      }
      if ((message.toolCallId ?? "") !== "") {
        label += ` ${message.toolCallId}`;
      }
      return {
        role: message.role,
        label,
        text,
        shown: 0,
      };
    });
  }

  /** Renders the bounded overview shown on the first adaptive turn. */
  overview(tokens: number): string {
    const lines: string[] = [];
    lines.push(
      `History 1..${this.entries.length}. User messages and checkpoint:\n`,
    );
    let remaining = Math.floor(tokens / 2);
    for (let index = 0; index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (entry.role !== "user" || remaining < 32) {
        continue;
      }
      const part = pagePrefix(entry.text, remaining - 16);
      entry.shown = byteLength(part);
      const line = `[${index + 1}] ${part}\n`;
      lines.push(line);
      remaining -= estimateTextTokens(line);
    }
    lines.push("Timeline samples:\n");
    const samples = Math.min(
      this.entries.length,
      Math.max(1, Math.floor(tokens / 128)),
    );
    for (let sample = 0; sample < samples; sample++) {
      const index =
        samples <= 1
          ? 0
          : Math.floor((sample * (this.entries.length - 1)) / (samples - 1));
      const entry = this.entries[index];
      lines.push(
        `[${index + 1}] ${textPrefix(entry.label, 40)} (${byteLength(
          entry.text,
        )} bytes) ${textPrefix(entry.text, 96)}\n`,
      );
    }
    return lines.join("");
  }

  /** Reports the next required user-message continuation, or empty. */
  pending(): string {
    for (let index = 0; index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (entry.role === "user" && entry.shown < byteLength(entry.text)) {
        return `Read remaining user text with start=${
          index + 1
        } offset=${entry.shown} detail=full before submitting.`;
      }
    }
    return "";
  }

  /** Reads an inclusive 1-based message range at a UTF-8 byte offset. */
  read(
    signal: AbortSignal | undefined,
    start: number,
    end: number,
    offset: number,
    detail: string,
    tokens: number,
  ): string {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      !Number.isInteger(offset) ||
      start < 1 ||
      end < start ||
      end > this.entries.length ||
      offset < 0
    ) {
      throw new Error(
        `invalid range, use 1..${this.entries.length} and nonnegative byte offset`,
      );
    }
    const lines: string[] = [];
    let remaining = tokens;
    for (let number = start; number <= end; number++) {
      throwIfAborted(signal);
      const entry = this.entries[number - 1];
      const bytes = toBytes(entry.text);
      if (
        offset > bytes.length ||
        (offset < bytes.length && isContinuationByte(bytes[offset]))
      ) {
        throw new Error("invalid byte offset");
      }
      if (remaining < 96) {
        lines.push(`Continue start=${number} offset=0`);
        break;
      }
      let limit = remaining - 64;
      switch (detail) {
        case "overview":
          limit = Math.min(limit, 48);
          break;
        case "compact":
          limit = Math.min(limit, 512);
          break;
        case "full":
        case "":
          break;
        default:
          throw new Error("unknown detail");
      }
      const suffix = fromBytes(bytes.subarray(offset));
      const part = pagePrefix(suffix, limit);
      const line = `[${number}] ${textPrefix(entry.label, 32)} ${part}\n`;
      lines.push(line);
      remaining -= estimateTextTokens(line);
      const next = offset + byteLength(part);
      if (offset <= entry.shown) {
        entry.shown = Math.max(entry.shown, next);
      }
      if (next < bytes.length) {
        lines.push(`Continue start=${number} offset=${next}\n`);
        remaining -= 20;
        if (detail === "full" || detail === "") {
          break;
        }
      }
      offset = 0;
    }
    return lines.join("");
  }

  /** Searches history literally, returning bounded offset hits. */
  search(
    signal: AbortSignal | undefined,
    query: string,
    roles: string[],
    limit: number,
    tokens: number,
  ): string {
    if (query === "" || limit < 1) {
      throw new Error("provide a nonempty query and positive max_results");
    }
    const lines: string[] = [];
    let remaining = tokens;
    let left = limit;
    for (let index = 0; index < this.entries.length; index++) {
      throwIfAborted(signal);
      const entry = this.entries[index];
      if (roles.length > 0 && !roles.includes(entry.role)) {
        continue;
      }
      const characterOffset = entry.text.indexOf(query);
      if (characterOffset < 0) {
        continue;
      }
      const offset = byteLength(entry.text.slice(0, characterOffset));
      const line = `[${index + 1}] ${entry.role} offset=${offset} ${textPrefix(
        entry.text.slice(characterOffset),
        160,
      )}\n`;
      lines.push(line);
      remaining -= estimateTextTokens(line);
      left--;
      if (left === 0 || remaining < 200) {
        break;
      }
    }
    if (lines.length === 0) {
      return "No matches.";
    }
    return lines.join("");
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

/** Estimates the history request's token size for reader budgeting. */
export function estimateMessagesForReader(
  messages: Message[],
  settings: CompactionSettings,
  model: Model | null,
  estimator?: TokenEstimator | null,
): number {
  const est =
    estimator ??
    resolveTokenEstimator(settings, model) ??
    genericTokenEstimator;
  return est.estimateMessagesTokens(messages);
}

/** Exposes the block serializer only for tests that need the exact text. */
export function compactionReaderMessageText(message: Message): string {
  return serializeMessageText(message);
}
