// The web capability runtime: provider registries plus selection/fan-out.
//
// Selection mirrors dsh's provider seam: a configured provider id is honoured
// when present, otherwise the first registered available provider wins. The
// runtime never owns tool schemas or formatting; the model-facing tools call
// through here.

import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from "./types.ts";
import { WebError } from "./types.ts";

export interface WebRuntimeOptions {
  searchProvider?: string;
  fetchProvider?: string;
}

export class WebRuntime {
  readonly #searchProviders = new Map<string, WebSearchProvider>();
  readonly #fetchProviders = new Map<string, WebFetchProvider>();
  readonly #searchProvider: string;
  readonly #fetchProvider: string;

  constructor(options: WebRuntimeOptions = {}) {
    this.#searchProvider = (options.searchProvider ?? "").trim();
    this.#fetchProvider = (options.fetchProvider ?? "").trim();
  }

  registerSearchProvider(provider: WebSearchProvider): () => void {
    if (provider.id.trim() === "") {
      throw new TypeError("web search provider id is required");
    }
    if (this.#searchProviders.has(provider.id)) {
      throw new Error(`duplicate web search provider: ${provider.id}`);
    }
    this.#searchProviders.set(provider.id, provider);
    return () => {
      if (this.#searchProviders.get(provider.id) === provider) {
        this.#searchProviders.delete(provider.id);
      }
    };
  }

  registerFetchProvider(provider: WebFetchProvider): () => void {
    if (provider.id.trim() === "") {
      throw new TypeError("web fetch provider id is required");
    }
    if (this.#fetchProviders.has(provider.id)) {
      throw new Error(`duplicate web fetch provider: ${provider.id}`);
    }
    this.#fetchProviders.set(provider.id, provider);
    return () => {
      if (this.#fetchProviders.get(provider.id) === provider) {
        this.#fetchProviders.delete(provider.id);
      }
    };
  }

  searchProviders(): WebSearchProvider[] {
    return [...this.#searchProviders.values()];
  }

  fetchProviders(): WebFetchProvider[] {
    return [...this.#fetchProviders.values()];
  }

  searchReady(): boolean {
    return this.#selectSearchProvider() !== undefined;
  }

  fetchReady(): boolean {
    return this.#selectFetchProvider() !== undefined;
  }

  async search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResult> {
    const provider = this.#selectSearchProvider();
    if (provider === undefined) {
      throw new WebError(
        this.#searchProvider === ""
          ? "no web search provider is configured"
          : `web search provider ${JSON.stringify(this.#searchProvider)} is unavailable`,
        "WEB_PROVIDER_UNAVAILABLE",
      );
    }
    return await provider.search(request, signal);
  }

  async fetch(
    request: WebFetchRequest,
    signal?: AbortSignal,
  ): Promise<WebFetchResult> {
    const provider = this.#selectFetchProvider();
    if (provider === undefined) {
      throw new WebError(
        this.#fetchProvider === ""
          ? "no web fetch provider is configured"
          : `web fetch provider ${JSON.stringify(this.#fetchProvider)} is unavailable`,
        "WEB_PROVIDER_UNAVAILABLE",
      );
    }
    return await provider.fetch(request, signal);
  }

  #selectSearchProvider(): WebSearchProvider | undefined {
    if (this.#searchProvider !== "") {
      const provider = this.#searchProviders.get(this.#searchProvider);
      if (provider !== undefined && provider.available?.() !== false) {
        return provider;
      }
      return undefined;
    }
    for (const provider of this.#searchProviders.values()) {
      if (provider.available?.() !== false) return provider;
    }
    return undefined;
  }

  #selectFetchProvider(): WebFetchProvider | undefined {
    if (this.#fetchProvider !== "") {
      const provider = this.#fetchProviders.get(this.#fetchProvider);
      if (provider !== undefined && provider.available?.() !== false) {
        return provider;
      }
      return undefined;
    }
    for (const provider of this.#fetchProviders.values()) {
      if (provider.available?.() !== false) return provider;
    }
    return undefined;
  }
}
