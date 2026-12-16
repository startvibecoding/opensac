// Capability-neutral web search/fetch vocabulary.
//
// Model-facing tools (`web_search` / `web_fetch`) depend only on this seam; the
// concrete providers live beside it (HTTP fetch, DeepSeek Anthropic-compatible
// Messages search). A future Cordis plugin can register another provider
// without changing the tools or their schemas.

/** Stable error carrying a machine-readable web failure code. */
export class WebError extends Error {
  readonly code: string;

  constructor(message: string, code: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WebError";
    this.code = code;
  }
}

/** One normalized search source. */
export interface WebSearchSource {
  url: string;
  title?: string;
  snippet?: string;
  summary?: string;
  publishedAt?: string;
}

/** One normalized search outcome. */
export interface WebSearchResult {
  content?: string;
  sources: WebSearchSource[];
  truncated: boolean;
}

export interface WebSearchRequest {
  query: string;
  maxResults?: number;
}

/** One web provider's user-facing availability description. */
export interface WebProviderDescription {
  id: string;
  description?: string;
}

export interface WebSearchProvider extends WebProviderDescription {
  available?(): boolean;
  search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResult>;
}

/** One fetched page body before model-facing markdown conversion. */
export type WebFetchBody =
  { kind: "html"; content: string } | { kind: "text"; content: string };

export interface WebFetchResult {
  url: string;
  statusCode: number;
  body: WebFetchBody;
  truncated: boolean;
}

export interface WebFetchRequest {
  url: string;
}

export interface WebFetchProvider extends WebProviderDescription {
  available?(): boolean;
  fetch(
    request: WebFetchRequest,
    signal?: AbortSignal,
  ): Promise<WebFetchResult>;
}
