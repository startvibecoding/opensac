// DeepSeek web search through an Anthropic-compatible Messages request with
// the native `web_search_20250305` server tool.
//
// The response carries structured `web_search_tool_result` blocks; the text
// answer is optional. No prose scraping fallback: without a result block the
// provider fails loudly.

import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from "./types.ts";

export const DEEPSEEK_SEARCH_PROVIDER_ID = "deepseek-official";
export const DEEPSEEK_DEFAULT_BASE_URL =
  "https://api.deepseek.com/anthropic/v1";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-v4-flash";
export const DEEPSEEK_DEFAULT_API_VERSION = "2023-06-01";
export const DEEPSEEK_DEFAULT_MAX_TOKENS = 4096;
export const DEEPSEEK_DEFAULT_MAX_USES = 5;

export interface DeepSeekSearchProviderOptions {
  /** Endpoint base (for example `https://api.deepseek.com/anthropic/v1`). */
  baseURL: string;
  apiKey: string;
  model: string;
  apiVersion?: string;
  maxTokens?: number;
  maxUses?: number;
  fetch?: typeof fetch;
}

interface AnthropicResponseBlock {
  type?: string;
  text?: string;
  citations?: Array<{
    url?: string;
    cited_text?: string;
  }>;
  content?: Array<{
    type?: string;
    url?: string;
    title?: string;
    snippet?: string;
    page_age?: string;
  }>;
}

interface AnthropicResponse {
  content?: AnthropicResponseBlock[];
  error?: { message?: string };
}

export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = DEEPSEEK_SEARCH_PROVIDER_ID;
  readonly description =
    "DeepSeek native web search via Anthropic-compatible Messages; uses a model turn per search.";
  readonly #options: DeepSeekSearchProviderOptions;
  readonly #fetch: typeof fetch;

  constructor(options: DeepSeekSearchProviderOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
  }

  available(): boolean {
    return this.#options.apiKey.trim() !== "";
  }

  endpoint(): string {
    const base = this.#options.baseURL.trim().replace(/\/+$/, "");
    if (base === "") return "https://api.deepseek.com/anthropic/v1/messages";
    return /\/messages$/i.test(base) ? base : `${base}/messages`;
  }

  async search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResult> {
    const query = request.query.trim();
    if (query === "")
      throw new WebError("query is required", "WEB_INVALID_REQUEST");
    if (!this.available()) {
      throw new WebError(
        "web_search is not configured: set webSearch.apiKey or DEEPSEEK_API_KEY",
        "WEB_PROVIDER_UNAVAILABLE",
      );
    }
    const apiVersion = this.#options.apiVersion ?? DEEPSEEK_DEFAULT_API_VERSION;
    const body = {
      model: this.#options.model || DEEPSEEK_DEFAULT_MODEL,
      max_tokens: this.#options.maxTokens ?? DEEPSEEK_DEFAULT_MAX_TOKENS,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: query }],
        },
      ],
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: this.#options.maxUses ?? DEEPSEEK_DEFAULT_MAX_USES,
        },
      ],
      thinking: { type: "disabled" },
    };
    let response: Response;
    try {
      response = await this.#fetch(this.endpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.#options.apiKey,
          authorization: `Bearer ${this.#options.apiKey}`,
          "anthropic-version": apiVersion,
          accept: "application/json",
        },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted === true) {
        throw new WebError("web search aborted", "WEB_ABORTED", {
          cause: error,
        });
      }
      throw new WebError(
        `web_search request failed: ${error instanceof Error ? error.message : String(error)}`,
        "WEB_NETWORK_ERROR",
        { cause: error },
      );
    }
    const text = await response.text();
    if (!response.ok) {
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as AnthropicResponse;
        if (typeof parsed.error?.message === "string")
          detail = parsed.error.message;
      } catch {
        // keep the raw body
      }
      throw new WebError(
        `web_search provider returned HTTP ${response.status}${detail === "" ? "" : `: ${detail.slice(0, 500)}`}`,
        "WEB_PROVIDER_ERROR",
      );
    }
    let parsed: AnthropicResponse;
    try {
      parsed = JSON.parse(text) as AnthropicResponse;
    } catch (error) {
      throw new WebError(
        "web_search response is not valid JSON",
        "WEB_PROVIDER_ERROR",
        {
          cause: error,
        },
      );
    }
    return mapAnthropicSearchResponse(parsed);
  }
}

/** Maps one Anthropic-compatible Messages response to normalized sources. */
export function mapAnthropicSearchResponse(
  response: AnthropicResponse,
): WebSearchResult {
  const blocks = response.content ?? [];
  const resultBlocks = blocks.filter(
    (block) => block.type === "web_search_tool_result",
  );
  if (resultBlocks.length === 0) {
    throw new WebError(
      "DeepSeek returned no web_search_tool_result blocks; the request may not have triggered native web search",
      "WEB_PROVIDER_ERROR",
    );
  }
  const snippets = new Map<string, string>();
  for (const block of blocks) {
    if (block.type !== "text") continue;
    for (const cite of block.citations ?? []) {
      if (
        typeof cite.url === "string" &&
        cite.url !== "" &&
        typeof cite.cited_text === "string" &&
        cite.cited_text !== "" &&
        !snippets.has(cite.url)
      ) {
        snippets.set(cite.url, cite.cited_text);
      }
    }
  }
  const seen = new Set<string>();
  const sources: WebSearchSource[] = [];
  for (const block of resultBlocks) {
    for (const item of block.content ?? []) {
      if (item.type !== "web_search_result") continue;
      const url = typeof item.url === "string" ? item.url : "";
      if (url === "" || seen.has(url)) continue;
      seen.add(url);
      const snippet =
        typeof item.snippet === "string" && item.snippet !== ""
          ? item.snippet
          : snippets.get(url);
      sources.push({
        url,
        ...(typeof item.title === "string" && item.title !== ""
          ? { title: item.title }
          : {}),
        ...(snippet !== undefined && snippet !== "" ? { snippet } : {}),
        ...(typeof item.page_age === "string" && item.page_age !== ""
          ? { publishedAt: item.page_age }
          : {}),
      });
    }
  }
  const answer = blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
  return {
    ...(answer === "" ? {} : { content: answer }),
    sources,
    truncated: false,
  };
}
