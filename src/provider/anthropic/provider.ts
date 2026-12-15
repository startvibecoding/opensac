//
// Wire structs keep the Go JSON tag keys (snake_case) as TypeScript property
// names, mirroring the existing convention that a TS field name equals its
// `json:"..."` tag. Domain types (Model, ChatParams, StreamEvent, ...) remain
// camelCase as ported in ../types.ts.
//
// Deviation: `Chat(ctx, params) <-chan StreamEvent` maps to
// `chat(params): AsyncIterable<StreamEvent>`; the abort channel maps to
// `params.abort` (an AbortSignal) and is threaded into `fetch`.
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { wrapError } from "../errors.ts";
import { BaseProvider } from "../base.ts";
import { debugCompleteResponse, debugJSON } from "../debug.ts";
import { hostedToolType } from "../hosted_tools.ts";
import {
  deepSeekReservedHostedToolNamesList,
  hostedToolDeepSeekReadURL,
  hostedToolDeepSeekWebSearch,
  hostedToolWebSearch,
  isDeepSeekReservedHostedToolName,
} from "../hosted_tools.ts";
import {
  deepSeekReservedClientToolAliases,
  deepSeekReservedToolAlias,
  isDeepSeekBaseURL,
  normalizeDeepSeekModelID,
} from "../vendor_deepseek.ts";
import { decodeBase64 } from "../../compat/encoding.ts";
import {
  applyHeaders,
  createStreamHttpClient,
  type HttpClient,
  type HTTPClientOptions,
} from "../http_client.ts";
import {
  createIdleTimeoutStream,
  streamIdleTimeoutMs,
} from "../idle_timeout.ts";
import {
  type Provider as ProviderInterface,
  StreamStartTimeoutError,
  supportsNativeTitleBaseURL,
} from "../provider.ts";
import {
  asJsonRecord,
  optNumber,
  optRecord,
  optString,
  parseJsonRecord,
} from "../../util/json.ts";
import {
  formatRetryMessage,
  isRetryable,
  type RetryConfig,
  retryDelay,
  retryErrorDetail,
} from "../retry.ts";
import { type RequestDefaults } from "../request_defaults.ts";
import {
  type ChatParams,
  type ContentBlock,
  type Message,
  type Model,
  type ModelPricing,
  type ResponseOptions,
  samplingParamsDisabled,
  streamDone,
  streamError,
  type StreamEvent,
  streamReplayBlock,
  streamRetry,
  streamStart,
  streamTextDelta,
  streamThinkDelta,
  streamThinkSignature,
  streamToolCall,
  streamUsage,
  thinkingHigh,
  type ThinkingLevel,
  thinkingLow,
  thinkingMax,
  thinkingMedium,
  thinkingMinimal,
  thinkingOff,
  thinkingXHigh,
  type ToolCallBlock,
  type ToolDefinition,
  type Usage,
} from "../types.ts";
import { providerUserAgent } from "../../ua/ua.ts";

// ─── wire types (JSON tag keys) ──────────────────────────────────────────────

interface AnthropicRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string | AnthropicContentBlock[];
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stream: boolean;
  thinking?: AnthropicThinking;
  output_config?: AnthropicOutputConfig;
  title?: { enabled: boolean };
  stop_sequences?: string[];
  metadata?: AnthropicMetadata;
  safety_check?: AnthropicSafetyCheck;
}

interface AnthropicMetadata {
  user_id: string;
}

interface AnthropicSafetyCheck {
  level: string;
}

// anthropicToolChoice keeps parallel tool use enabled explicitly. Anthropic
// defaults to allowing parallel tool calls, but sending the option prevents a
// compatible gateway from silently changing that default.
interface AnthropicToolChoice {
  type: string;
  name?: string;
  disable_parallel_tool_use?: boolean;
}

interface AnthropicThinking {
  type: string;
  budget_tokens?: number;
  display?: string;
}

interface AnthropicOutputConfig {
  effort: string;
}

interface AnthropicMessage {
  role: string;
  content: string | AnthropicContentBlock[];
}

interface AnthropicCacheControl {
  type: string;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  /** Pointer semantics in Go: an empty thinking block must still be emitted. */
  thinking?: string;
  /** opaque payload for redacted_thinking blocks */
  data?: string;
  signature?: string;
  source?: AnthropicImage | AnthropicDocumentSource;
  title?: string;
  context?: string;
  id?: string;
  name?: string;
  tool_name?: string;
  tool?: AnthropicContentBlock;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  cache_control?: AnthropicCacheControl;
  /** decoded provider-native replay record (incoming stream only) */
  raw?: Record<string, unknown>;
}

interface AnthropicImage {
  type: string;
  media_type: string;
  data: string;
}

interface AnthropicDocumentSource {
  type: string;
  media_type?: string;
  data?: string;
  url?: string;
  file_id?: string;
}

interface AnthropicTool {
  type?: string;
  name?: string;
  description?: string;
  input_schema?: unknown;
  defer_loading?: boolean;
}

interface AnthropicResponse {
  type: string;
  index?: number;
  delta?: AnthropicDelta;
  content_block?: AnthropicContentBlock;
  message?: AnthropicMsg;
  usage?: AnthropicUsage;
  error?: AnthropicStreamError;
}

interface AnthropicStreamError {
  type: string;
  message: string;
}

interface AnthropicDelta {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  stop_reason?: string;
  partial_json?: string;
  title?: string;
}

interface AnthropicMsg {
  id: string;
  content?: unknown;
  stop_reason?: string;
  usage?: AnthropicUsage;
}

// Usage payloads are partial on the wire (proxies and `message_delta` carry
// only the fields they update), so the fields stay optional and read as
// `undefined` when absent — exactly the legacy cast behavior.
interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  server_tool_use?: AnthropicServerToolUsage;
}

interface AnthropicServerToolUsage {
  web_search_requests?: number;
  tool_search?: number;
}

// ─── SSE decode guard ──────────────────────────────────────────────────────────
// The legacy unchecked JSON.parse cast asserted nothing: shape garbage
// (missing or mistyped fields) crossed the boundary as typed lies and surfaced
// as runtime errors mid-stream. These decoders read every field the stream
// loop consumes through the src/util/json.ts readers, with Go `json.Unmarshal`
// semantics: required fields zero-fill, optional fields read as `undefined`,
// malformed entries drop, and unknown event types keep passing through the
// switch default untouched (forward compatible with new Anthropic events).

/** Decodes one `data:` payload of the Anthropic Messages event stream. */
export function decodeAnthropicStreamEvent(
  data: string,
): AnthropicResponse | undefined {
  const rec = parseJsonRecord(data);
  if (rec === undefined) return undefined;
  const type = optString(rec, "type");
  if (type === undefined && !("error" in rec)) {
    return undefined;
  }
  const event: AnthropicResponse = { type: type ?? "" };
  const index = optNumber(rec, "index");
  if (index !== undefined) event.index = index;
  const delta = optRecord(rec, "delta");
  if (delta !== undefined) event.delta = decodeAnthropicDelta(delta);
  const contentBlock = optRecord(rec, "content_block");
  if (contentBlock !== undefined) {
    event.content_block = decodeAnthropicContentBlock(contentBlock);
  }
  const message = optRecord(rec, "message");
  if (message !== undefined) event.message = decodeAnthropicMsg(message);
  const usage = decodeAnthropicUsage(rec["usage"]);
  if (usage !== undefined) event.usage = usage;
  const error = optRecord(rec, "error");
  if (error !== undefined) event.error = decodeAnthropicStreamError(error);
  return event;
}

function decodeAnthropicDelta(rec: Record<string, unknown>): AnthropicDelta {
  const delta: AnthropicDelta = {};
  const type = optString(rec, "type");
  if (type !== undefined) delta.type = type;
  const text = optString(rec, "text");
  if (text !== undefined) delta.text = text;
  const thinking = optString(rec, "thinking");
  if (thinking !== undefined) delta.thinking = thinking;
  const signature = optString(rec, "signature");
  if (signature !== undefined) delta.signature = signature;
  const stopReason = optString(rec, "stop_reason");
  if (stopReason !== undefined) delta.stop_reason = stopReason;
  const partialJson = optString(rec, "partial_json");
  if (partialJson !== undefined) delta.partial_json = partialJson;
  const title = optString(rec, "title");
  if (title !== undefined) delta.title = title;
  return delta;
}

function decodeAnthropicContentBlock(
  rec: Record<string, unknown>,
): AnthropicContentBlock {
  const blockType = optString(rec, "type") ?? "";
  const block: AnthropicContentBlock = { type: blockType };
  const id = optString(rec, "id");
  if (id !== undefined) block.id = id;
  const name = optString(rec, "name");
  if (name !== undefined) block.name = name;
  const data = optString(rec, "data");
  if (data !== undefined) block.data = data;
  const input = asJsonRecord(rec["input"]);
  if (input !== undefined) block.input = input;
  if (isAnthropicReplayBlock(blockType)) {
    block.raw = rec;
  }
  return block;
}

const anthropicReplayBlockTypes = new Set([
  "server_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "tool_search_tool_result",
  "tool_reference",
  "tool_addition",
]);

function isAnthropicReplayBlock(blockType: string): boolean {
  return anthropicReplayBlockTypes.has(blockType);
}

function cloneRawRecord(raw: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(raw);
  } catch {
    return { ...raw };
  }
}

/** Merges streamed input JSON into a provider-native replay block record. */
function mergeAnthropicBlockInput(
  raw: Record<string, unknown>,
  streamed: string,
): Record<string, unknown> {
  const copy = cloneRawRecord(raw);
  const trimmed = streamed.trim();
  if (trimmed === "") return copy;
  let input: unknown;
  try {
    input = JSON.parse(trimmed);
  } catch {
    return copy;
  }
  copy["input"] = input;
  return copy;
}

/** Converts a decoded provider-native replay record back to a wire block. */
function rawBlockToAnthropic(raw: unknown): AnthropicContentBlock | undefined {
  const rec = asJsonRecord(raw);
  if (rec === undefined) return undefined;
  return cloneRawRecord(rec) as unknown as AnthropicContentBlock;
}

function decodeAnthropicMsg(rec: Record<string, unknown>): AnthropicMsg {
  const msg: AnthropicMsg = { id: optString(rec, "id") ?? "" };
  if ("content" in rec) msg.content = rec["content"];
  const stopReason = optString(rec, "stop_reason");
  if (stopReason !== undefined) msg.stop_reason = stopReason;
  const usage = decodeAnthropicUsage(rec["usage"]);
  if (usage !== undefined) msg.usage = usage;
  return msg;
}

function decodeAnthropicUsage(value: unknown): AnthropicUsage | undefined {
  const rec = asJsonRecord(value);
  if (rec === undefined) return undefined;
  const usage: AnthropicUsage = {};
  const inputTokens = optNumber(rec, "input_tokens");
  if (inputTokens !== undefined) usage.input_tokens = inputTokens;
  const outputTokens = optNumber(rec, "output_tokens");
  if (outputTokens !== undefined) usage.output_tokens = outputTokens;
  const cacheCreation = optNumber(rec, "cache_creation_input_tokens");
  if (cacheCreation !== undefined) {
    usage.cache_creation_input_tokens = cacheCreation;
  }
  const cacheRead = optNumber(rec, "cache_read_input_tokens");
  if (cacheRead !== undefined) usage.cache_read_input_tokens = cacheRead;
  const serverToolUse = optRecord(rec, "server_tool_use");
  if (serverToolUse !== undefined) {
    const toolUsage: AnthropicServerToolUsage = {};
    const webSearch = optNumber(serverToolUse, "web_search_requests");
    if (webSearch !== undefined) toolUsage.web_search_requests = webSearch;
    const toolSearch = optNumber(serverToolUse, "tool_search");
    if (toolSearch !== undefined) toolUsage.tool_search = toolSearch;
    usage.server_tool_use = toolUsage;
  }
  return usage;
}

function decodeAnthropicStreamError(
  rec: Record<string, unknown>,
): AnthropicStreamError {
  return {
    type: optString(rec, "type") ?? "",
    message: optString(rec, "message") ?? "",
  };
}

// ─── provider ────────────────────────────────────────────────────────────────

/** Provider implements the Anthropic Messages API. */
export class Provider extends BaseProvider implements ProviderInterface {
  apiKey: string;
  private baseURL: string;
  /** Exposed for tests, mirroring Go's replaceable `p.client`. */
  client: HttpClient;
  private headers: Record<string, string> | undefined;

  /** "", "anthropic", "deepseek", "xiaomi" */
  private thinkingFormat = "";
  /** undefined = off (must be explicitly enabled), true = on, false = off */
  private cacheControlEnabled: boolean | undefined = undefined;

  private retryConfig: RetryConfig | undefined;
  private stopSequences: string[] = [];
  private userId = "";
  private safetyCheck = "";

  /** Installs provider-level request defaults from the resolved preset. */
  setRequestDefaults(defaults: RequestDefaults): void {
    this.stopSequences = [...defaults.stopSequences];
    this.userId = defaults.userId.trim();
    this.safetyCheck = defaults.safetyCheck.trim();
  }

  constructor(
    apiKey: string,
    baseURL: string,
    models: Model[],
    client: HttpClient,
  ) {
    super("anthropic", models);
    if (baseURL === "") baseURL = "https://api.anthropic.com";
    if (apiKey === "") apiKey = nodeRuntime.env.get("ANTHROPIC_API_KEY") ?? "";
    this.apiKey = apiKey;
    this.baseURL = baseURL.replace(/\/+$/, "");
    this.client = client;
  }

  /** Returns the protocol/API type. */
  api(): string {
    return "anthropic-messages";
  }

  /** Reports whether this endpoint supports native conversation titles. */
  supportsNativeTitle(): boolean {
    return supportsNativeTitleBaseURL(this.baseURL);
  }

  /**
   * Sets the thinking parameter format.
   * "anthropic" = thinking with budget_tokens, "deepseek" = thinking with
   * output_config, "xiaomi" = legacy thinking-only format.
   */
  setThinkingFormat(format: string): void {
    this.thinkingFormat = format;
  }

  /** Sets the retry configuration for this provider. */
  setRetryConfig(cfg: RetryConfig | undefined): void {
    this.retryConfig = cfg;
  }

  /** Sets custom HTTP headers applied to every provider request. */
  setHeaders(headers: Record<string, string> | undefined): void {
    this.headers = cloneHeaders(headers);
  }

  /**
   * Sets whether to use cache_control markers.
   * undefined = off (default), true = on, false = off.
   */
  setCacheControlEnabled(enabled: boolean | undefined): void {
    this.cacheControlEnabled = enabled;
  }

  /**
   * Returns whether cache_control markers should be used. Must be explicitly
   * enabled via setCacheControlEnabled or provider config "cacheControl": true.
   * Defaults to false when not configured.
   */
  isCacheControlEnabled(): boolean {
    if (this.cacheControlEnabled !== undefined) {
      return this.cacheControlEnabled;
    }
    return false;
  }

  /** Sends a chat request and returns a stream of events. */
  async *chat(params: ChatParams): AsyncGenerator<StreamEvent> {
    if (this.apiKey === "") {
      yield {
        type: streamError,
        error: new Error("ANTHROPIC_API_KEY not set"),
      };
      return;
    }

    let modelID = params.modelId;
    if (modelID === "") {
      const models = this.models();
      modelID = models.length > 0 ? models[0].id : "claude-sonnet-4-20250514";
    }
    const requestModelID = this.requestModelID(modelID);
    let model = this.getModel(modelID);
    if (requestModelID !== modelID && model === undefined) {
      model = this.getModel(requestModelID);
    }

    let maxTokens = params.maxTokens;
    if (maxTokens <= 0) {
      // The Anthropic Messages API requires max_tokens and rejects values above
      // the model's output limit, so an explicit zero ("no output limit") cannot
      // be honored by omission or by the context window size; fall back to the
      // default.
      maxTokens = 16384;
    }
    const stopSequenceInput =
      params.stopSequences !== undefined && params.stopSequences.length > 0
        ? params.stopSequences
        : this.stopSequences;
    let stopSequences: string[];
    try {
      stopSequences = normalizeStopSequences(stopSequenceInput);
    } catch (err) {
      yield {
        type: streamError,
        error: err instanceof Error ? err : new Error(String(err)),
      };
      return;
    }

    const reqBody: AnthropicRequest = {
      model: requestModelID,
      messages: this.convertMessages(params),
      tools: this.convertTools(params.tools ?? []),
      temperature: params.temperature,
      top_p: params.topP,
      stream: true,
      max_tokens: maxTokens,
    };
    if (stopSequences.length > 0) reqBody.stop_sequences = stopSequences;
    let userID = (params.userId ?? "").trim();
    if (userID === "") userID = this.userId;
    if (userID !== "") reqBody.metadata = { user_id: userID };
    let safetyCheck = (params.safetyCheck ?? "").trim();
    if (safetyCheck === "") safetyCheck = this.safetyCheck;
    if (this.isDeepSeekEndpoint()) {
      switch (safetyCheck.toLowerCase()) {
        case "high":
          reqBody.safety_check = { level: "high" };
          break;
        case "":
        case "low":
          break;
        default:
          yield {
            type: streamError,
            error: new Error(
              `unsupported DeepSeek safety_check level ${JSON.stringify(safetyCheck)} (use high or low)`,
            ),
          };
          return;
      }
    }
    if (params.titleEnabled === true && this.supportsNativeTitle()) {
      reqBody.title = { enabled: true };
    }

    if (params.systemPrompt !== "") {
      if (this.isCacheControlEnabled()) {
        // Send system prompt as content block array with cache_control for
        // prompt caching.
        reqBody.system = [
          {
            type: "text",
            text: params.systemPrompt,
            cache_control: { type: "ephemeral" },
          },
        ];
      } else {
        // Send system prompt as simple string (for proxies that don't support
        // array format).
        reqBody.system = params.systemPrompt;
      }
    }

    let thinkingActive = false;
    let thinkingFormat = "";
    if (
      params.thinkingLevel !== thinkingOff &&
      model !== undefined &&
      model.reasoning
    ) {
      // Determine thinking format: explicit config > URL auto-detect > default.
      thinkingActive = true;
      thinkingFormat = this.thinkingFormatForModel(model);
      switch (thinkingFormat) {
        case "deepseek":
          reqBody.thinking = { type: "enabled" };
          reqBody.output_config = {
            effort: deepseekReasoningEffort(params.thinkingLevel),
          };
          break;
        case "xiaomi":
          reqBody.thinking = { type: "enabled" };
          break;
        case "adaptive":
          reqBody.thinking = { type: "adaptive", display: "summarized" };
          reqBody.output_config = {
            effort: anthropicAdaptiveEffort(params.thinkingLevel),
          };
          break;
        default: // "anthropic" or ""
          if (useAdaptiveThinking(model, modelID)) {
            reqBody.thinking = { type: "adaptive", display: "summarized" };
            reqBody.output_config = {
              effort: anthropicAdaptiveEffort(params.thinkingLevel),
            };
          } else {
            if (maxTokens <= 1024) {
              yield {
                type: streamError,
                error: new Error(
                  `manual thinking requires max_tokens above 1024 (got ${maxTokens})`,
                ),
              };
              return;
            }
            reqBody.thinking = {
              type: "enabled",
              budget_tokens: Math.min(
                thinkingBudget(params.thinkingLevel),
                maxTokens - 1,
              ),
            };
          }
      }
    } else if (
      params.thinkingLevel === thinkingOff &&
      model !== undefined &&
      model.reasoning
    ) {
      switch (this.thinkingFormatForModel(model)) {
        case "deepseek":
        case "thinking-only":
          // DeepSeek thinking defaults on; type=disabled is the documented
          // Anthropic-compatible off switch. "thinking-only" is the same switch
          // without an effort field, so an explicit off must still send it
          // instead of silently leaving thinking enabled.
          reqBody.thinking = { type: "disabled" };
          break;
        case "adaptive":
          // Adaptive third-party models (MiniMax) think by default when the
          // field is omitted, so honor an explicit off with the disabled
          // switch, mirroring DeepSeek V4.1's reasoning_effort="none".
          reqBody.thinking = { type: "disabled" };
          break;
      }
    }

    const toolChoice = anthropicToolChoiceFor(
      model,
      reqBody.tools ?? [],
      params.responseOptions,
      thinkingActive,
      this.deepSeekToolChoiceAliases(params.tools ?? []),
    );
    if (toolChoice !== undefined) reqBody.tool_choice = toolChoice;

    // The Anthropic API rejects temperature/top_p when thinking is enabled, and
    // some models reject sampling parameters entirely (compat flag). DeepSeek
    // is the exception: its flash model documents an effective top_p in
    // thinking mode, while temperature is fixed to 1.0.
    if (thinkingActive) {
      delete reqBody.temperature;
      if (thinkingFormat !== "deepseek") delete reqBody.top_p;
    } else if (samplingParamsDisabled(model)) {
      delete reqBody.temperature;
      delete reqBody.top_p;
    }

    // Build the request body once (reused across retries).
    const body = JSON.stringify(reqBody);

    debugJSON("Anthropic request JSON", body);

    // Retry loop: retries only the initial HTTP connection, not the SSE stream.
    let maxRetries = 0;
    let baseDelayMs = 2000;
    if (this.retryConfig !== undefined && this.retryConfig.enabled) {
      maxRetries = this.retryConfig.maxRetries;
      baseDelayMs = this.retryConfig.baseDelayMs;
    }

    // Builds the StreamRetry event and its backoff delay for an attempt.
    const retryPlan = (
      attempt: number,
      err: unknown,
    ): { event: StreamEvent; delay: number } => {
      const delay = retryDelay(attempt, baseDelayMs);
      const event: StreamEvent = {
        type: streamRetry,
        retryAttempt: attempt + 1,
        retryMax: maxRetries,
        retryMaxAttempts: maxRetries,
        retryAfterMs: delay,
        error: new Error(formatRetryMessage(attempt, maxRetries, delay, err)),
        retryDetail: retryErrorDetail(err),
      };
      return { event, delay };
    };

    const waitOrAbort = async (delay: number): Promise<boolean> => {
      const signal = params.abort;
      if (signal?.aborted) return false;
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          cleanup();
          resolve(true);
        }, delay);
        const onAbort = () => {
          cleanup();
          resolve(false);
        };
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (params.abort?.aborted) {
        yield {
          type: streamError,
          error: new Error("aborted"),
          stopReason: "aborted",
        };
        return;
      }

      const headers = new Headers();
      headers.set("Content-Type", "application/json");
      headers.set("x-api-key", this.apiKey);
      headers.set("anthropic-version", "2023-06-01");
      headers.set("Accept", "text/event-stream");
      headers.set("User-Agent", providerUserAgent());
      if (body.includes('"file_id"')) {
        // File-referenced documents require the Files API beta header on
        // DeepSeek. Other /messages fields ignore this header.
        headers.set("anthropic-beta", "files-api-2025-04-14");
      }
      applyHeaders(headers, this.headers);

      let resp: Response;
      try {
        resp = await this.client.fetch(`${this.baseURL}/v1/messages`, {
          method: "POST",
          body,
          headers,
          signal: params.abort,
        });
      } catch (err) {
        if (attempt < maxRetries && isRetryable(err, 0)) {
          const plan = retryPlan(attempt, err);
          yield plan.event;
          if (!(await waitOrAbort(plan.delay))) {
            yield {
              type: streamError,
              error: new Error("aborted"),
              stopReason: "aborted",
            };
            return;
          }
          continue;
        }
        yield { type: streamError, error: wrapError("send", err) };
        return;
      }

      if (resp.status !== 200) {
        const b = await resp.text();
        debugJSON("Anthropic response JSON", b);
        const err = new Error(`HTTP ${resp.status}: ${b}`);
        if (attempt < maxRetries && isRetryable(err, resp.status)) {
          const plan = retryPlan(attempt, err);
          yield plan.event;
          if (!(await waitOrAbort(plan.delay))) {
            yield {
              type: streamError,
              error: new Error("aborted"),
              stopReason: "aborted",
            };
            return;
          }
          continue;
        }
        yield {
          type: streamError,
          error: new Error(`API error ${resp.status}: ${b}`),
        };
        return;
      }

      const streamBody = createIdleTimeoutStream(
        resp.body,
        streamIdleTimeoutMs,
      );
      const state = { visibleOutput: false };
      let streamErr: unknown = undefined;
      try {
        for await (const event of this.parseSSE(streamBody, params, state)) {
          yield event;
        }
      } catch (err) {
        streamErr = err;
      }
      if (streamErr === undefined) {
        return;
      }
      if (
        attempt < maxRetries &&
        !state.visibleOutput &&
        isRetryable(streamErr, 0)
      ) {
        const plan = retryPlan(attempt, streamErr);
        yield plan.event;
        if (!(await waitOrAbort(plan.delay))) {
          yield {
            type: streamError,
            error: new Error("aborted"),
            stopReason: "aborted",
          };
          return;
        }
        continue;
      }
      yield {
        type: streamError,
        error: wrapError("stream read error", streamErr),
        stopReason: "error",
      };
      return;
    }

    yield {
      type: streamError,
      error: new Error(`all ${maxRetries} retry attempts exhausted`),
    };
  }

  private async *parseSSE(
    body: ReadableStream<Uint8Array> | null,
    params: ChatParams,
    state: { visibleOutput: boolean },
  ): AsyncGenerator<StreamEvent> {
    const wireAliases = this.deepSeekWireToolCallAliases(params.tools ?? []);
    let textContent = "";
    let reasonContent = "";
    let thinkSignature = "";
    let blockThinking = "";
    let messageStopped = false;
    const toolCalls: ToolCallBlock[] = [];
    const toolCallBuffers = new Map<number, string>();
    const toolCallInitial = new Map<number, string>();
    let stopReason = "";
    let title = "";
    const acc: { usage: Usage | undefined } = { usage: undefined };
    let currentBlockType = "";
    let toolCallIndex = -1;
    let serverBlockRaw: Record<string, unknown> | undefined;
    let serverBlockInput = "";

    yield { type: streamStart };

    const reader = body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleLine = (line: string): boolean => {
      if (!line.startsWith("data: ")) return true;
      const data = line.slice("data: ".length);
      const event = decodeAnthropicStreamEvent(data);
      if (event === undefined) return true;
      if (event.type === "") {
        if (event.error !== undefined) {
          const message = anthropicStreamErrorMessage(event.error);
          if (isAnthropicStreamStartTimeoutMessage(message)) {
            throw new StreamStartTimeoutError(message);
          }
          throw new Error(message);
        }
        return true;
      }

      switch (event.type) {
        case "message_stop":
          messageStopped = true;
          break;
        case "message_start":
          if (event.message?.usage !== undefined) {
            acc.usage = applyAnthropicUsage(
              acc.usage,
              event.message.usage,
              this.isDeepSeekEndpoint(),
            );
          }
          break;
        case "content_block_start":
          if (event.content_block !== undefined) {
            currentBlockType = event.content_block.type;
            serverBlockRaw = undefined;
            serverBlockInput = "";
            if (isAnthropicReplayBlock(currentBlockType)) {
              state.visibleOutput = true;
              if (event.content_block.raw !== undefined) {
                serverBlockRaw = cloneRawRecord(event.content_block.raw);
              }
            }
            if (currentBlockType === "redacted_thinking") {
              state.visibleOutput = true;
              pending.push({
                type: streamReplayBlock,
                replayBlock: {
                  type: currentBlockType,
                  data: event.content_block.data ?? "",
                },
              });
            }
            if (event.content_block.type === "tool_use") {
              state.visibleOutput = true;
              toolCallIndex = toolCalls.length;
              toolCalls.push({
                id: event.content_block.id ?? "",
                name: event.content_block.name ?? "",
              });
              toolCallBuffers.set(toolCallIndex, "");
              const input = event.content_block.input;
              if (input !== undefined && input !== null) {
                toolCallInitial.set(toolCallIndex, JSON.stringify(input));
              }
            }
          }
          break;
        case "content_block_delta":
          if (event.delta === undefined) break;
          switch (event.delta.type) {
            case "text_delta": {
              state.visibleOutput = true;
              const delta = event.delta.text ?? "";
              textContent += delta;
              pending.push({ type: streamTextDelta, textDelta: delta });
              break;
            }
            case "thinking_delta": {
              state.visibleOutput = true;
              const delta = event.delta.thinking ?? "";
              reasonContent += delta;
              blockThinking += delta;
              pending.push({ type: streamThinkDelta, thinkDelta: delta });
              break;
            }
            case "signature_delta":
              state.visibleOutput = true;
              thinkSignature += event.delta.signature ?? "";
              break;
            case "input_json_delta":
              if (toolCallIndex >= 0) {
                state.visibleOutput = true;
                toolCallBuffers.set(
                  toolCallIndex,
                  (toolCallBuffers.get(toolCallIndex) ?? "") +
                    (event.delta.partial_json ?? ""),
                );
              } else if (isAnthropicReplayBlock(currentBlockType)) {
                state.visibleOutput = true;
                serverBlockInput += event.delta.partial_json ?? "";
              }
              break;
          }
          break;
        case "content_block_stop":
          if (currentBlockType === "thinking" && thinkSignature !== "") {
            state.visibleOutput = true;
            pending.push({
              type: streamThinkSignature,
              thinkSignature,
            });
            // Preserve the signed thinking block exactly as streamed so a
            // continuation can replay it; reconstructing it from the accumulated
            // deltas loses provider-specific block boundaries.
            pending.push({
              type: streamReplayBlock,
              replayBlock: {
                type: "thinking",
                thinking: blockThinking,
                signature: thinkSignature,
              },
            });
            thinkSignature = "";
          }
          if (
            currentBlockType === "tool_use" &&
            toolCallIndex >= 0 &&
            toolCallIndex < toolCalls.length
          ) {
            const raw = mergeToolCallInput(
              toolCallInitial.get(toolCallIndex) ?? "",
              toolCallBuffers.get(toolCallIndex) ?? "",
            );
            const decoded = decodeToolArguments(raw);
            const call = toolCalls[toolCallIndex];
            if (
              wireAliases !== undefined &&
              wireAliases[call.name] !== undefined
            ) {
              call.name = wireAliases[call.name];
            }
            call.arguments = decoded.arguments;
            if (decoded.invalidArguments !== undefined) {
              call.invalidArguments = decoded.invalidArguments;
            }
            state.visibleOutput = true;
            pending.push({ type: streamToolCall, toolCall: call });
          }
          if (
            isAnthropicReplayBlock(currentBlockType) &&
            serverBlockRaw !== undefined
          ) {
            state.visibleOutput = true;
            pending.push({
              type: streamReplayBlock,
              replayBlock: {
                type: currentBlockType,
                raw: mergeAnthropicBlockInput(serverBlockRaw, serverBlockInput),
              },
            });
          }
          serverBlockRaw = undefined;
          serverBlockInput = "";
          toolCallIndex = -1;
          blockThinking = "";
          break;
        case "message_delta":
          if (
            event.delta !== undefined &&
            event.delta.stop_reason !== undefined &&
            event.delta.stop_reason !== ""
          ) {
            stopReason = event.delta.stop_reason;
          }
          if (event.delta?.title !== undefined && event.delta.title !== "") {
            title = event.delta.title;
          }
          if (event.usage !== undefined) {
            // DeepSeek requires the final message_delta usage to be used as-is.
            // Other Anthropic-compatible gateways may serialize zero-valued
            // placeholders for fields they report only in message_start, so
            // keep the first non-zero value for those endpoints.
            acc.usage = applyAnthropicUsage(
              acc.usage,
              event.usage,
              this.isDeepSeekEndpoint(),
            );
          }
          break;
        case "error": {
          // Return the error instead of emitting a terminal StreamError so the
          // caller's retry loop can classify it (e.g. overloaded_error) and
          // retry while no visible output has been produced yet.
          throw new Error(anthropicStreamErrorMessage(event.error));
        }
      }
      return true;
    };

    // `pending` lets handleLine queue events without being a generator itself.
    const pending: StreamEvent[] = [];

    try {
      if (reader !== undefined) {
        while (true) {
          if (params.abort?.aborted) {
            yield {
              type: streamError,
              error: new Error("aborted"),
              stopReason: "aborted",
            };
            return;
          }
          let result: ReadableStreamReadResult<Uint8Array>;
          try {
            result = await reader.read();
          } catch (err) {
            if (params.abort?.aborted) {
              yield {
                type: streamError,
                error: new Error("aborted"),
                stopReason: "aborted",
              };
              return;
            }
            throw err;
          }
          if (result.done) break;
          buffer += decoder.decode(result.value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            const cont = handleLine(line.replace(/\r$/, ""));
            while (pending.length > 0) yield pending.shift()!;
            if (!cont) return;
          }
        }
        buffer += decoder.decode();
        if (buffer.length > 0) {
          handleLine(buffer.replace(/\r$/, ""));
          while (pending.length > 0) yield pending.shift()!;
        }
      }

      if (acc.usage !== undefined) {
        const finalUsage = acc.usage;
        finalUsage.totalTokens =
          finalUsage.input +
          finalUsage.cacheRead +
          finalUsage.cacheWrite +
          finalUsage.output;
        state.visibleOutput = true;
        yield { type: streamUsage, usage: finalUsage };
      }
      if (!messageStopped) {
        // A stream that ends without its terminal marker is a truncated turn; a
        // clean end must not be reported as a normal completion so the agent can
        // classify and retry it.
        throw new Error("unexpected EOF: stream ended without message_stop");
      }
      yield title === ""
        ? { type: streamDone, stopReason }
        : { type: streamDone, stopReason, title };
    } finally {
      debugCompleteResponse({
        provider: "anthropic",
        api: "messages",
        content: textContent,
        reasoning: reasonContent,
        toolCalls,
        stopReason,
        usage: acc.usage,
      });
    }
  }

  convertMessages(params: ChatParams): AnthropicMessage[] {
    const cacheEnabled = this.isCacheControlEnabled();
    const messages: AnthropicMessage[] = [];
    for (let i = 0; i < params.messages.length; i++) {
      const msg = params.messages[i];
      const am: AnthropicMessage = { role: msg.role, content: "" };
      if (msg.role === "toolResult") {
        // Anthropic requires all tool_result blocks for the preceding assistant
        // tool_use blocks to be in the next user message, before any other
        // content. Group consecutive tool results to preserve that shape.
        const run = this.convertToolResultRun(params.messages, i, cacheEnabled);
        messages.push({ role: "user", content: run.blocks });
        i = run.next - 1;
        continue;
      } else if (msg.contents !== undefined && msg.contents.length > 0) {
        const blocks: AnthropicContentBlock[] = [];
        for (const c of msg.contents) {
          let block: AnthropicContentBlock | undefined;
          switch (c.type) {
            case "text":
              block = { type: "text", text: c.text ?? "" };
              break;
            case "image":
              if (c.image !== undefined) {
                if (msg.role === "assistant" && this.isDeepSeekEndpoint()) {
                  // DeepSeek rejects assistant images with 400. Preserve the
                  // reference without turning the replay into a failed request.
                  block = { type: "text", text: "[Unsupported Image]" };
                } else {
                  block = {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: c.image.mimeType,
                      data: c.image.data,
                    },
                  };
                }
              }
              break;
            case "file":
              if (c.file !== undefined) {
                block = this.convertDocumentBlock(c.file);
              }
              break;
            case "thinking":
              block = {
                type: "thinking",
                thinking: c.thinking ?? "",
                signature: c.signature ?? "",
              };
              break;
            case "redacted_thinking":
              block = { type: c.type, data: c.data ?? "" };
              break;
            case "tool_reference":
            case "toolReference":
              if (c.raw !== undefined) {
                block = rawBlockToAnthropic(c.raw);
              } else if ((c.toolName ?? "") !== "") {
                block = { type: "tool_reference", tool_name: c.toolName };
              }
              break;
            case "tool_addition":
            case "toolAddition":
              if (c.raw !== undefined) {
                block = rawBlockToAnthropic(c.raw);
              } else if ((c.toolName ?? "") !== "") {
                block = {
                  type: "tool_addition",
                  tool: { type: "tool_reference", tool_name: c.toolName },
                };
              }
              break;
            case "toolCall":
              if (c.toolCall !== undefined) {
                let input: Record<string, unknown> = {};
                const args = c.toolCall.arguments;
                if (
                  args !== undefined &&
                  args !== null &&
                  typeof args === "object" &&
                  !Array.isArray(args)
                ) {
                  input = args as Record<string, unknown>;
                }
                block = {
                  type: "tool_use",
                  id: c.toolCall.id,
                  name: this.deepSeekHistoryToolName(
                    params.tools ?? [],
                    c.toolCall.name,
                  ),
                  input,
                };
              }
              break;
          }
          if (block === undefined) {
            if (c.raw !== undefined) {
              block = rawBlockToAnthropic(c.raw) ?? { type: c.type };
            } else {
              block = { type: c.type };
            }
          }
          // Pass through cache_control from provider content blocks (only if
          // enabled).
          if (c.cache_control !== undefined && cacheEnabled) {
            block.cache_control = { type: c.cache_control.type };
          }
          blocks.push(block);
        }
        if (
          blocks.length === 1 &&
          blocks[0].type === "text" &&
          blocks[0].cache_control === undefined
        ) {
          am.content = blocks[0].text ?? "";
        } else {
          am.content = blocks;
        }
      } else {
        am.content = msg.content ?? "";
      }
      messages.push(am);
    }
    return messages;
  }

  private convertToolResultRun(
    messages: Message[],
    start: number,
    cacheEnabled: boolean,
  ): { blocks: AnthropicContentBlock[]; next: number } {
    const resultBlocks: AnthropicContentBlock[] = [];
    const imageBlocks: AnthropicContentBlock[] = [];
    const fileBlocks: AnthropicContentBlock[] = [];
    const deepSeek = this.isDeepSeekEndpoint();
    let i = start;
    while (i < messages.length && messages[i].role === "toolResult") {
      const converted = this.convertToolResultMessage(
        messages[i],
        cacheEnabled,
      );
      resultBlocks.push(converted.block);
      imageBlocks.push(...converted.images);
      fileBlocks.push(...converted.files);
      i++;
    }
    const extra = deepSeek ? fileBlocks : [...imageBlocks, ...fileBlocks];
    return { blocks: [...resultBlocks, ...extra], next: i };
  }

  private convertToolResultMessage(
    msg: Message,
    cacheEnabled: boolean,
  ): {
    block: AnthropicContentBlock;
    images: AnthropicContentBlock[];
    files: AnthropicContentBlock[];
  } {
    let textContent = msg.content ?? "";
    const imageBlocks: AnthropicContentBlock[] = [];
    const contentBlocks: AnthropicContentBlock[] = [];
    const fileBlocks: AnthropicContentBlock[] = [];
    const deepSeek = this.isDeepSeekEndpoint();
    let hasCacheControl = false;

    if (msg.contents !== undefined && msg.contents.length > 0) {
      const textParts: string[] = [];
      for (const c of msg.contents) {
        switch (c.type) {
          case "text":
            if ((c.text ?? "") !== "") textParts.push(c.text ?? "");
            if (c.cache_control !== undefined) hasCacheControl = true;
            break;
          case "image":
            if (c.image !== undefined) {
              const block: AnthropicContentBlock = {
                type: "image",
                source: {
                  type: "base64",
                  media_type: c.image.mimeType,
                  data: c.image.data,
                },
              };
              if (deepSeek) {
                // DeepSeek expects media attached to the tool result itself.
                contentBlocks.push(block);
              } else {
                imageBlocks.push(block);
              }
            }
            break;
          case "tool_reference":
          case "toolReference":
            if ((c.toolName ?? "") !== "") {
              contentBlocks.push({
                type: "tool_reference",
                tool_name: c.toolName,
              });
            }
            break;
          case "file":
            if (c.file !== undefined) {
              const block = this.convertDocumentBlock(c.file);
              if (block.type !== "") fileBlocks.push(block);
            }
            break;
        }
      }
      if (textParts.length > 0) {
        textContent = textParts.join("\n");
      }
    }

    if (textContent.trim() === "" && contentBlocks.length === 0) {
      textContent = "Tool completed with no output.";
    }

    let content: unknown = textContent;
    if (contentBlocks.length > 0) {
      const blocks: AnthropicContentBlock[] = [];
      if (textContent !== "") {
        blocks.push({ type: "text", text: textContent });
      }
      blocks.push(...contentBlocks);
      content = blocks;
    }

    const block: AnthropicContentBlock = {
      type: "tool_result",
      tool_use_id: msg.toolCallId ?? "",
      content,
    };
    if (msg.isError === true) block.is_error = true;
    if (hasCacheControl && cacheEnabled) {
      block.cache_control = { type: "ephemeral" };
    }
    return { block, images: imageBlocks, files: fileBlocks };
  }

  private convertTools(tools: ToolDefinition[]): AnthropicTool[] {
    const serverTools: AnthropicTool[] = [];
    let clientTools: AnthropicTool[] = [];
    let allDeferred = true;
    const deepSeek = this.isDeepSeekEndpoint();
    const seenServerTypes = new Set<string>();
    for (const t of tools) {
      if (t.kind === "hosted") {
        if (deepSeek) {
          switch (t.name) {
            case hostedToolWebSearch:
            case hostedToolDeepSeekWebSearch:
              if (!seenServerTypes.has(hostedToolDeepSeekWebSearch)) {
                seenServerTypes.add(hostedToolDeepSeekWebSearch);
                serverTools.push({
                  type: hostedToolDeepSeekWebSearch,
                  name: hostedToolDeepSeekWebSearch,
                });
              }
              break;
            case hostedToolDeepSeekReadURL:
              if (!seenServerTypes.has(hostedToolDeepSeekReadURL)) {
                seenServerTypes.add(hostedToolDeepSeekReadURL);
                serverTools.push({
                  type: hostedToolDeepSeekReadURL,
                  name: hostedToolDeepSeekReadURL,
                });
              }
              break;
          }
          // DeepSeek forbids mixing its hosted web tools with any other
          // server tool in the same request.
          continue;
        }
        if (
          t.name === hostedToolDeepSeekWebSearch ||
          t.name === hostedToolDeepSeekReadURL
        ) {
          continue;
        }
        const toolType = hostedToolType(t.providerType ?? "", t.name);
        if (toolType === "") continue;
        serverTools.push({ type: toolType, name: t.name });
        continue;
      }
      if (t.deferLoading !== true) allDeferred = false;
      clientTools.push({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(t.deferLoading === true ? { defer_loading: true } : {}),
      });
    }
    if (deepSeek && serverTools.length > 0) {
      const aliases = deepSeekReservedClientToolAliases(tools, true) ?? {};
      const filtered: AnthropicTool[] = [];
      for (const tool of clientTools) {
        const alias = aliases[tool.name ?? ""];
        if (alias !== undefined && alias !== "") {
          filtered.push({ ...tool, name: alias });
        } else if (isDeepSeekReservedHostedToolName(tool.name ?? "")) {
          continue;
        } else {
          filtered.push(tool);
        }
      }
      clientTools = filtered;
      // DeepSeek does not allow deferred tools together with hosted web tools.
      clientTools = clientTools.map((tool) => {
        const copy = { ...tool };
        delete copy.defer_loading;
        return copy;
      });
    }
    // At least one tool must be immediately visible. A hosted server tool is
    // already loaded; otherwise load the first client tool when all deferred.
    if (serverTools.length === 0 && clientTools.length > 0 && allDeferred) {
      const first = { ...clientTools[0] };
      delete first.defer_loading;
      clientTools[0] = first;
    }
    return [...serverTools, ...clientTools];
  }

  /** Reports whether baseURL targets DeepSeek's official API host. */
  isDeepSeekEndpoint(): boolean {
    return isDeepSeekBaseURL(this.baseURL);
  }

  /** Implements NativeDeepSeekWebToolsProvider. */
  supportsDeepSeekNativeWebTools(): boolean {
    return this.isDeepSeekEndpoint();
  }

  private deepSeekHostedWebToolsDeclared(tools: ToolDefinition[]): boolean {
    if (!this.isDeepSeekEndpoint()) return false;
    for (const tool of tools) {
      if (tool.kind !== "hosted") continue;
      if (
        tool.name === hostedToolWebSearch ||
        tool.name === hostedToolDeepSeekWebSearch ||
        tool.name === hostedToolDeepSeekReadURL
      ) {
        return true;
      }
    }
    return false;
  }

  /** Implements HostedToolAliasProvider. */
  hostedToolAliases(
    tools: ToolDefinition[],
  ): Record<string, string> | undefined {
    if (
      !this.isDeepSeekEndpoint() ||
      !this.deepSeekHostedWebToolsDeclared(tools)
    ) {
      return undefined;
    }
    return deepSeekReservedClientToolAliases(tools, true);
  }

  private deepSeekToolChoiceAliases(
    tools: ToolDefinition[],
  ): Record<string, string> {
    if (!this.deepSeekHostedWebToolsDeclared(tools)) return {};
    const aliases: Record<string, string> = {
      ...(deepSeekReservedClientToolAliases(tools, true) ?? {}),
    };
    const names = new Set<string>();
    for (const tool of tools) {
      if (tool.kind !== "hosted") names.add(tool.name.trim());
    }
    for (const reserved of deepSeekReservedHostedToolNamesList()) {
      const mapped = deepSeekReservedToolAlias(reserved);
      if (
        mapped.ok &&
        names.has(mapped.alias) &&
        !names.has(reserved) &&
        aliases[reserved] === undefined
      ) {
        aliases[reserved] = mapped.alias;
      }
    }
    return aliases;
  }

  private deepSeekHistoryToolName(
    tools: ToolDefinition[],
    name: string,
  ): string {
    if (!this.deepSeekHostedWebToolsDeclared(tools)) return name;
    const mapped = deepSeekReservedToolAlias(name);
    return mapped.ok ? mapped.alias : name;
  }

  private deepSeekWireToolCallAliases(
    tools: ToolDefinition[],
  ): Record<string, string> | undefined {
    const aliases = deepSeekReservedClientToolAliases(
      tools,
      this.deepSeekHostedWebToolsDeclared(tools),
    );
    if (aliases === undefined) return undefined;
    const inverse: Record<string, string> = {};
    for (const [canonical, wire] of Object.entries(aliases)) {
      inverse[wire] = canonical;
    }
    return inverse;
  }

  /** Implements HostedToolReservedNamesProvider. */
  hostedToolReservedNames(tools: ToolDefinition[]): string[] {
    if (!this.isDeepSeekEndpoint()) return [];
    for (const tool of tools) {
      if (tool.kind !== "hosted") continue;
      if (
        tool.name === hostedToolWebSearch ||
        tool.name === hostedToolDeepSeekWebSearch ||
        tool.name === hostedToolDeepSeekReadURL
      ) {
        return [...deepSeekReservedHostedToolNamesList()];
      }
    }
    return [];
  }

  private requestModelID(modelID: string): string {
    if (!this.isDeepSeekEndpoint()) return modelID;
    return normalizeDeepSeekModelID(modelID);
  }

  private convertDocumentBlock(
    file: NonNullable<ContentBlock["file"]>,
  ): AnthropicContentBlock {
    const block: AnthropicContentBlock = {
      type: "document",
      title: file.title,
      context: file.description,
    };
    if ((file.id ?? "") !== "") {
      block.source = { type: "file", file_id: file.id };
      return block;
    }
    let mimeType = (file.mimeType ?? "").trim();
    if (mimeType === "") mimeType = "application/pdf";
    if ((file.data ?? "") !== "") {
      if (this.isDeepSeekEndpoint()) {
        if (mimeType.toLowerCase().startsWith("text/")) {
          try {
            const decoded = new TextDecoder().decode(
              decodeBase64(file.data as string),
            );
            block.source = {
              type: "text",
              media_type: mimeType,
              data: decoded,
            };
            return block;
          } catch {
            // fall through to the explicit unavailable notice
          }
        }
        return {
          type: "text",
          text: `[document unavailable: DeepSeek requires a Files API file_id for ${mimeType} attachments]`,
        };
      }
      block.source = {
        type: "base64",
        media_type: mimeType,
        data: file.data,
      };
      return block;
    }
    if ((file.url ?? "") !== "" && !this.isDeepSeekEndpoint()) {
      block.source = { type: "url", url: file.url };
      return block;
    }
    return {
      type: "text",
      text: `[document unavailable: no inline data or Files API reference for ${mimeType}]`,
    };
  }

  private thinkingFormatForModel(model: Model): string {
    if (this.thinkingFormat !== "") {
      return this.thinkingFormat;
    }
    if (
      model.compat?.thinkingFormat !== undefined &&
      model.compat.thinkingFormat !== ""
    ) {
      return model.compat.thinkingFormat;
    }
    const lowerBaseURL = this.baseURL.toLowerCase();
    if (lowerBaseURL.includes("deepseek")) {
      return "deepseek";
    }
    if (lowerBaseURL.includes("xiaomimimo")) {
      return "xiaomi";
    }
    return "";
  }
}

function anthropicStreamErrorMessage(
  streamErr: AnthropicStreamError | undefined,
): string {
  if (streamErr === undefined || streamErr.message === "") {
    return "stream error";
  }
  if (streamErr.type !== "") {
    return `${streamErr.type}: ${streamErr.message}`;
  }
  return streamErr.message;
}

function isAnthropicStreamStartTimeoutMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    message.includes("超时")
  );
}

function applyAnthropicUsage(
  dst: Usage | undefined,
  src: AnthropicUsage,
  finalWins: boolean,
): Usage {
  const usage: Usage = dst ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (finalWins) {
    if (src.input_tokens !== undefined) usage.input = src.input_tokens;
    if (src.output_tokens !== undefined) usage.output = src.output_tokens;
    if (src.cache_read_input_tokens !== undefined) {
      usage.cacheRead = src.cache_read_input_tokens;
    }
    if (src.cache_creation_input_tokens !== undefined) {
      usage.cacheWrite = src.cache_creation_input_tokens;
    }
  } else {
    if (
      src.input_tokens !== undefined &&
      src.input_tokens > 0 &&
      usage.input === 0
    ) {
      usage.input = src.input_tokens;
    }
    if (src.output_tokens !== undefined && src.output_tokens > 0) {
      usage.output = src.output_tokens;
    }
    if (
      src.cache_read_input_tokens !== undefined &&
      src.cache_read_input_tokens > 0 &&
      usage.cacheRead === 0
    ) {
      usage.cacheRead = src.cache_read_input_tokens;
    }
    if (
      src.cache_creation_input_tokens !== undefined &&
      src.cache_creation_input_tokens > 0 &&
      usage.cacheWrite === 0
    ) {
      usage.cacheWrite = src.cache_creation_input_tokens;
    }
  }
  if (src.server_tool_use !== undefined) {
    usage.serverToolUse = {
      webSearchRequests: src.server_tool_use.web_search_requests ?? 0,
      toolSearch: src.server_tool_use.tool_search ?? 0,
      toolFetchRequests: 0,
    };
  }
  return usage;
}

function cloneHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const keys = Object.keys(headers);
  if (keys.length === 0) return undefined;
  const cloned: Record<string, string> = {};
  for (const name of keys) cloned[name] = headers[name];
  return cloned;
}

function tryParseObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Merges the tool-call input supplied in content_block_start with the input
 * fragment streamed afterwards, returning a JSON document.
 */
export function mergeToolCallInput(initial: string, streamed: string): string {
  let init = initial.trim();
  let str = streamed.trim();
  if (init === "null") init = "";
  if (str === "null") str = "";
  if (init === "") {
    if (str === "") return "{}";
    return str;
  }
  if (str === "") return init;

  // A few gateways include an initial object and then stream a second object.
  // Merge those objects instead of concatenating two invalid JSON documents.
  const initialObject = tryParseObject(init);
  const streamedObject = tryParseObject(str);
  if (initialObject !== undefined && streamedObject !== undefined) {
    for (const [key, value] of Object.entries(streamedObject)) {
      initialObject[key] = value;
    }
    const merged = JSON.stringify(initialObject);
    if (merged !== undefined) return merged;
  }
  // Keep the initial object when a gateway terminates the streamed fragment as
  // invalid JSON. Returning the fragment alone would discard valid input already
  // supplied in content_block_start and create an unusable call.
  const preserved = tryParseObject(init);
  if (preserved !== undefined) {
    const s = JSON.stringify(preserved);
    if (s !== undefined) return s;
  }
  return str;
}

/** Decodes merged tool-call arguments into the provider-neutral block shape. */
export function decodeToolArguments(raw: string): {
  arguments?: unknown;
  invalidArguments?: string;
} {
  if (raw === "") return { arguments: {} };
  try {
    return { arguments: JSON.parse(raw) };
  } catch {
    return { invalidArguments: raw };
  }
}

export function modelSupportsParallelToolCalls(model: Model): boolean {
  const v = model.compat?.supportsParallelToolCalls;
  return v === undefined ? true : v;
}

export function modelSupportsToolChoice(model: Model): boolean {
  const v = model.compat?.supportsToolChoice;
  return v === undefined ? true : v;
}

export function anthropicToolChoiceFor(
  model: Model | undefined,
  tools: AnthropicTool[],
  opts: ResponseOptions | undefined,
  thinkingActive = false,
  toolAliases: Record<string, string> = {},
): AnthropicToolChoice | undefined {
  if (
    tools.length === 0 ||
    model === undefined ||
    !modelSupportsParallelToolCalls(model) ||
    !modelSupportsToolChoice(model)
  ) {
    // When compatibility metadata says explicit parallel controls or
    // tool-choice controls are unsupported, omit the entire tool_choice object.
    // Some Anthropic-compatible gateways reject tool_choice even when its
    // parallel flag is disabled.
    return undefined;
  }
  let disableParallel = false;
  if (opts?.parallelTools !== undefined) {
    disableParallel = !opts.parallelTools;
  }
  let choiceType = "auto";
  let choiceName = "";
  if (opts?.toolChoice !== undefined) {
    switch (opts.toolChoice.type ?? "") {
      case "none":
        return { type: "none" };
      case "auto":
        choiceType = "auto";
        break;
      case "required":
      case "any":
        choiceType = "any";
        if (thinkingActive) choiceType = "auto";
        break;
      case "function":
      case "tool": {
        choiceType = "tool";
        choiceName = opts.toolChoice.name ?? "";
        if (toolAliases[choiceName] !== undefined) {
          choiceName = toolAliases[choiceName];
        }
        let available = false;
        for (const tool of tools) {
          if ((tool.type ?? "") === "" && tool.name === choiceName) {
            available = true;
            break;
          }
        }
        if (thinkingActive || choiceName === "" || !available) {
          choiceType = "auto";
          choiceName = "";
        }
        break;
      }
    }
  }
  return {
    type: choiceType,
    ...(choiceName !== "" ? { name: choiceName } : {}),
    disable_parallel_tool_use: disableParallel,
  };
}

function normalizeStopSequences(values: string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (value === "") continue;
    if (new TextEncoder().encode(value).length > 512) {
      throw new Error("stop sequence exceeds the 512-byte API limit");
    }
    result.push(value);
  }
  if (result.length > 16) {
    throw new Error(`too many stop sequences: ${result.length} (maximum 16)`);
  }
  return result;
}

/**
 * Maps a thinking level onto the DeepSeek effort scale. DeepSeek accepts
 * low/high/max natively and documents minimal->low and
 * medium/high/xhigh->high (and ultra->max, which has no OpenSAC level).
 */
function deepseekReasoningEffort(level: ThinkingLevel): string {
  switch (level) {
    case thinkingMinimal:
    case thinkingLow:
      return "low";
    case thinkingMedium:
    case thinkingHigh:
    case thinkingXHigh:
      return "high";
    case thinkingMax:
      return "max";
    default:
      return "high";
  }
}

function isAnthropicAdaptiveModel(modelID: string): boolean {
  return (
    modelID.startsWith("claude-opus-4-7") ||
    modelID.startsWith("claude-opus-4-6") ||
    modelID.startsWith("claude-sonnet-4-6")
  );
}

export function useAdaptiveThinking(model: Model, modelID: string): boolean {
  if (model.compat?.forceAdaptiveThinking === true) {
    return true;
  }
  return isAnthropicAdaptiveModel(modelID);
}

export function anthropicAdaptiveEffort(level: ThinkingLevel): string {
  switch (level) {
    case thinkingMinimal:
    case thinkingLow:
      return "low";
    case thinkingMedium:
      return "medium";
    case thinkingHigh:
      return "high";
    case thinkingXHigh:
      return "xhigh";
    case thinkingMax:
      return "max";
    default:
      return "high";
  }
}

export function thinkingBudget(level: ThinkingLevel): number {
  switch (level) {
    case thinkingMinimal:
      return 1024;
    case thinkingLow:
      return 4096;
    case thinkingMedium:
      return 10240;
    case thinkingHigh:
      return 32768;
    case thinkingXHigh:
    case thinkingMax:
      return 65536;
    default:
      return 10240;
  }
}

// ─── constructors ────────────────────────────────────────────────────────────

/** Returns the default Anthropic model list. */
export function defaultModels(): Model[] {
  return [
    {
      id: "claude-sonnet-4-20250514",
      name: "Claude 4 Sonnet",
      provider: "anthropic",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200000,
      maxTokens: 16384,
    },
    {
      id: "claude-3-5-sonnet-20241022",
      name: "Claude 3.5 Sonnet",
      provider: "anthropic",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200000,
      maxTokens: 8192,
    },
    {
      id: "claude-3-5-haiku-20241022",
      name: "Claude 3.5 Haiku",
      provider: "anthropic",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
      contextWindow: 200000,
      maxTokens: 8192,
    },
    {
      id: "claude-3-opus-20240229",
      name: "Claude 3 Opus",
      provider: "anthropic",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
      contextWindow: 200000,
      maxTokens: 4096,
    },
  ];
}

/** Creates a new Anthropic provider with default models. */
/**
 * Creates an Anthropic provider. Without explicit transport options a failed
 * client construction falls back to a bare streaming client (Go parity);
 * explicit options keep the wrapped failure.
 */
export function createAnthropicProvider(
  apiKey: string,
  baseURL: string,
  models: Model[] = defaultModels(),
  opts: HTTPClientOptions | undefined = undefined,
): Provider {
  try {
    let client: HttpClient;
    try {
      client = createStreamHttpClient(opts ?? {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`configure http proxy: ${msg}`);
    }
    return createAnthropicProviderWithHTTPClient(
      apiKey,
      baseURL,
      models,
      client,
    );
  } catch (err) {
    if (opts !== undefined) throw err;
    // Mirror the Go fallback: fall back to a bare client when the default
    // stream client cannot be constructed.
    return createAnthropicProviderWithHTTPClient(
      apiKey,
      baseURL,
      models,
      createStreamHttpClient({}),
    );
  }
}

/**
 * Creates a provider bound to the given HTTP client. Mirrors the unexported Go
 * helper and serves as the TS test seam.
 */
export function createAnthropicProviderWithHTTPClient(
  apiKey: string,
  baseURL: string,
  models: Model[],
  client: HttpClient,
): Provider {
  return new Provider(apiKey, baseURL, models, client);
}

// Keep ContentBlock referenced for the port's type surface.
export type { ContentBlock, ModelPricing };
