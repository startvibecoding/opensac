import { type ChatParams, type Model, type StreamEvent } from "./types.ts";

/** Provider is the interface that all LLM providers must implement. */
export interface Provider {
  /** Sends a chat request and returns a stream of events. */
  chat(params: ChatParams): AsyncIterable<StreamEvent>;

  /** Returns the provider's name (e.g. "openai", "anthropic"). */
  name(): string;

  /** Returns the protocol/API type (e.g. "openai-chat", "anthropic-messages"). */
  api(): string;

  /** Returns the list of available models. */
  models(): Model[];

  /** Returns a model by ID, or undefined if not found. */
  getModel(id: string): Model | undefined;

  /**
   * Reports whether this provider's endpoint can generate an in-band
   * conversation title. Callers enable it through ChatParams.titleEnabled and
   * read StreamEvent.title from STREAM_DONE.
   */
  supportsNativeTitle?(): boolean;
}

/**
 * Reports whether a base URL targets an endpoint that implements the in-band
 * conversation-title extension. Only DeepSeek's Messages, Responses, and Chat
 * Completions endpoints document it today.
 */
export function supportsNativeTitleBaseURL(baseURL: string): boolean {
  return baseURL.toLowerCase().includes("api.deepseek.com");
}
