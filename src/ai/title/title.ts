//
// Provider-neutral conversation title generation through the common provider
// interface. Provider-specific request/response handling stays inside the
// provider adapters.
//
// Deviation: Go returns `(string, error)`; this port returns `Promise<string>`
// and throws a typed `Error`.

import {
  type ChatParams,
  createUserMessage,
  type Message,
  type Model,
  type Provider,
  streamError,
  streamTextDelta,
  thinkingOff,
} from "../../provider/mod.ts";

export const maxTitleRunes = 50;
export const maxTitleContextMessages = 12;
export const maxTitleMessageRunes = 2000;
export const maxTitleOutputTokens = 64;
export const titlePrompt =
  "Based on this conversation, give it a concise display title. Reply with only the title, without quotes, markdown, or explanation. Use the user's language. Keep it under 50 characters.";
export const titleSystem =
  "You create short conversation titles. Return only one plain-text title.";

/** Thrown when the title model returns an empty title. */
export class EmptyTitleError extends Error {
  constructor() {
    super("title model returned an empty title");
    this.name = "EmptyTitleError";
  }
}

/**
 * Generates short display titles through the common provider interface.
 * Provider-specific request and response handling stays inside the provider
 * adapters.
 */
export class Generator {
  provider?: Provider;
  model?: Model;

  constructor(init: { provider?: Provider; model?: Model } = {}) {
    this.provider = init.provider;
    this.model = init.model;
  }

  /**
   * Creates a normalized title from the supplied conversation. When the title
   * model cannot produce text it returns the local first-user-message fallback
   * for callers that explicitly prefer a usable display name over an
   * AI-generated one.
   */
  async generate(messages: Message[]): Promise<string> {
    try {
      return await this.generateModel(messages);
    } catch (err) {
      const fallback = fallbackTitle(messages);
      if (fallback !== "") return fallback;
      throw err;
    }
  }

  /**
   * Creates a normalized title strictly from visible model output. It never
   * substitutes the first user message: callers that require an AI-generated
   * title can leave the session untitled and retry on a later Run instead of
   * persisting a misleading local fallback.
   */
  async generateModel(messages: Message[]): Promise<string> {
    if (this.provider === undefined) {
      throw new Error("title provider is required");
    }
    if (this.model === undefined) {
      throw new Error("title model is required");
    }
    if (messages.length === 0) {
      throw new EmptyTitleError();
    }
    let input = conversation(messages);
    if (input.length === 0) {
      throw new EmptyTitleError();
    }
    input = [...input, createUserMessage(titlePrompt)];
    let raw = "";
    const params: ChatParams = {
      messages: input,
      systemPrompt: titleSystem,
      modelId: this.model.id,
      maxTokens: maxTitleOutputTokens,
      // A title is a short labeling task, not a reasoning task. Leaving the
      // level empty makes reasoning models default to medium effort, which can
      // consume the entire output budget before any visible title text.
      thinkingLevel: thinkingOff,
    };
    for await (const event of this.provider.chat(params)) {
      switch (event.type) {
        case streamTextDelta:
          raw += event.textDelta ?? "";
          break;
        case streamError:
          if (event.error !== undefined) throw event.error;
          throw new Error("title provider returned an error");
      }
    }

    const name = normalizeTitle(raw);
    if (name === "") throw new EmptyTitleError();
    return name;
  }
}

/**
 * Creates a useful local title from the first user message when the title model
 * is unavailable or returns no text.
 */
export function fallbackTitle(messages: Message[]): string {
  for (const message of messages) {
    if (message.role !== "user" || message.systemInjected === true) continue;
    const name = normalizeTitle(messageText(message));
    if (name !== "") return name;
  }
  return "";
}

function messageText(message: Message): string {
  if ((message.content ?? "").trim() !== "") {
    return message.content ?? "";
  }
  const parts: string[] = [];
  for (const block of message.contents ?? []) {
    if ((block.text ?? "").trim() !== "") {
      parts.push(block.text ?? "");
    }
  }
  return parts.join(" ");
}

/**
 * Returns the bounded, text-only message view used by title generation.
 * Callers may hand it to a transient title agent without exposing provider tool
 * calls, media, attachments, or injected session context.
 */
export function conversation(messages: Message[]): Message[] {
  return titleConversation(messages);
}

/**
 * Builds a bounded, text-only view of the conversation for the detached title
 * request. Keeping the first real user message preserves the original topic
 * while the recent tail reflects how it evolved. Provider tool calls, media,
 * attachments, and injected context are deliberately omitted so a long session
 * cannot turn an optional title into an expensive or malformed provider
 * request.
 */
function titleConversation(messages: Message[]): Message[] {
  let firstUser: Message | undefined;
  let recent: Message[] = [];
  for (const message of messages) {
    if (
      message.systemInjected === true ||
      (message.role !== "user" && message.role !== "assistant")
    ) {
      continue;
    }
    let text = messageText(message).trim();
    if (text === "") continue;
    const runes = [...text];
    if (runes.length > maxTitleMessageRunes) {
      text = runes.slice(0, maxTitleMessageRunes).join("") + "…";
    }
    const plain: Message = {
      role: message.role,
      content: text,
      timestamp: message.timestamp,
    };
    if (message.role === "user" && firstUser === undefined) {
      firstUser = { ...plain };
    }
    recent.push(plain);
  }

  let tailLimit = maxTitleContextMessages;
  if (firstUser !== undefined) tailLimit--;
  if (recent.length > tailLimit) {
    recent = recent.slice(recent.length - tailLimit);
  }
  if (
    firstUser !== undefined &&
    !recent.some(
      (message) =>
        message.role === firstUser!.role &&
        (message.content ?? "") === (firstUser!.content ?? ""),
    )
  ) {
    recent = [firstUser, ...recent];
  }
  return recent;
}

/**
 * Removes common model formatting and limits a title by Unicode code points so
 * multibyte languages are not cut by byte length.
 */
export function normalizeTitle(raw: string): string {
  // Flatten control characters (including newlines and tabs) before trimming
  // wrapping characters. Use an explicit quote/markdown cutset here: a
  // malformed escape sequence would otherwise trim ordinary title letters such
  // as a leading or trailing "t".
  let name = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  name = name
    .split(/\s+/)
    .filter((part) => part !== "")
    .join(" ");
  for (;;) {
    const trimmed = name
      .trim()
      .replace(/^["'`#]+|["'`#]+$/g, "")
      .trim();
    if (trimmed === name) break;
    name = trimmed;
  }
  const runes = [...name];
  if (runes.length > maxTitleRunes) {
    return runes.slice(0, maxTitleRunes).join("");
  }
  return name;
}
