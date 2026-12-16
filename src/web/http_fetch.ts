// Anonymous HTTP(S) fetch provider for the web capability.
//
// Bounded retrieval only: HTTP(S) URLs without embedded credentials, manual
// same-origin redirects, timeout, response byte/char caps, content-type
// classification, and a conservative HTML-to-markdown conversion. It never
// sends ambient cookies or credentials and never executes page scripts.

import { providerUserAgent } from "../ua/ua.ts";
import {
  WebError,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResult,
} from "./types.ts";

export interface HttpFetchLimits {
  maxResponseBytes: number;
  maxBodyChars: number;
  timeoutMs: number;
  maxRedirects: number;
  userAgent?: string;
}

export const HTTP_FETCH_PROVIDER_ID = "http";
export const WEB_FETCH_MAX_URL_LENGTH = 2048;

const DEFAULT_LIMITS: HttpFetchLimits = {
  maxResponseBytes: 2 * 1024 * 1024,
  maxBodyChars: 200_000,
  timeoutMs: 30_000,
  maxRedirects: 5,
};

export type FetchableKind = "html" | "text";

/** Parses and validates one HTTP(S) URL without network access. */
export function parseFetchUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    throw new WebError(`invalid URL: ${input}`, "WEB_INVALID_URL", {
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebError(
      `unsupported URL scheme "${url.protocol}" (only http and https are allowed)`,
      "WEB_INVALID_URL",
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError(
      "credentials in URLs are not allowed",
      "WEB_BLOCKED_URL",
    );
  }
  return url;
}

/** Validates URL length and protocol/credentials policy. */
export function validateFetchUrl(input: string): URL {
  if (input.length > WEB_FETCH_MAX_URL_LENGTH) {
    throw new WebError(
      `URL exceeds the maximum length of ${WEB_FETCH_MAX_URL_LENGTH}`,
      "WEB_INVALID_URL",
    );
  }
  return parseFetchUrl(input.trim());
}

/** Classifies a Content-Type into an HTML or plain-text body kind. */
export function classifyContentType(
  contentType: string | null,
): FetchableKind | undefined {
  const mime = (contentType ?? "").replace(/;.*$/s, "").trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime.startsWith("text/")) return "text";
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  ) {
    return "text";
  }
  return undefined;
}

function parseCharset(contentType: string | null): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? "");
  return match?.[1]?.trim().toLowerCase();
}

function decoderForCharset(charset: string | undefined): TextDecoder {
  const declared = charset ?? "utf-8";
  try {
    return new TextDecoder(declared);
  } catch {
    throw new WebError(
      `unsupported charset "${declared}"`,
      "WEB_UNSUPPORTED_CONTENT_TYPE",
    );
  }
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

function isSameOrigin(a: URL, b: URL): boolean {
  return (
    a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port
  );
}

function combineSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(parent?.reason);
  if (parent?.aborted === true) controller.abort(parent.reason);
  else parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(
      new WebError(
        `web fetch timed out after ${timeoutMs}ms`,
        "WEB_FETCH_TIMEOUT",
      ),
    );
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Bounded anonymous HTTP(S) fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = HTTP_FETCH_PROVIDER_ID;
  readonly description =
    "Anonymous HTTP(S) fetch; no JavaScript, cookies, or login.";
  readonly #limits: HttpFetchLimits;
  readonly #fetch: typeof fetch;

  constructor(limits: Partial<HttpFetchLimits> = {}, fetchImpl?: typeof fetch) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    this.#fetch = fetchImpl ?? ((...args) => fetch(...args));
  }

  available(): boolean {
    return true;
  }

  async fetch(
    request: WebFetchRequest,
    signal?: AbortSignal,
  ): Promise<WebFetchResult> {
    if (signal?.aborted === true) {
      throw new WebError("web fetch aborted", "WEB_ABORTED");
    }
    const combined = combineSignal(signal, this.#limits.timeoutMs);
    try {
      return await this.#followAndRead(request.url, combined.signal);
    } catch (error) {
      if (
        combined.signal.aborted &&
        combined.signal.reason instanceof WebError
      ) {
        throw combined.signal.reason;
      }
      if (error instanceof WebError) throw error;
      throw new WebError(
        `web fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        "WEB_NETWORK_ERROR",
        { cause: error },
      );
    } finally {
      combined.dispose();
    }
  }

  async #followAndRead(
    initialUrl: string,
    signal: AbortSignal,
  ): Promise<WebFetchResult> {
    let current = validateFetchUrl(initialUrl);
    let redirects = 0;
    for (;;) {
      const response = await this.#requestOnce(current, signal);
      if (isRedirectStatus(response.status)) {
        if (redirects >= this.#limits.maxRedirects) {
          await response.body?.cancel().catch(() => undefined);
          throw new WebError(
            `exceeded the maximum of ${this.#limits.maxRedirects} redirects`,
            "WEB_REDIRECT_BLOCKED",
          );
        }
        const location = response.headers.get("location");
        if (location === null) {
          await response.body?.cancel().catch(() => undefined);
          throw new WebError(
            `redirect response (HTTP ${response.status}) without a Location header`,
            "WEB_PROVIDER_ERROR",
          );
        }
        const target = validateFetchUrl(new URL(location, current).toString());
        if (!isSameOrigin(target, current)) {
          await response.body?.cancel().catch(() => undefined);
          throw new WebError(
            `cross-origin redirect to ${target.origin} is not followed automatically; retry against that URL directly`,
            "WEB_REDIRECT_BLOCKED",
          );
        }
        await response.body?.cancel().catch(() => undefined);
        current = target;
        redirects++;
        continue;
      }
      return await this.#readBody(response, current);
    }
  }

  async #requestOnce(url: URL, signal: AbortSignal): Promise<Response> {
    return await this.#fetch(url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "user-agent": this.#limits.userAgent ?? providerUserAgent(),
        accept:
          "text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8,application/xml;q=0.7",
      },
      signal,
    });
  }

  async #readBody(response: Response, finalUrl: URL): Promise<WebFetchResult> {
    const contentType = response.headers.get("content-type");
    const kind = classifyContentType(contentType);
    if (kind === undefined) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebError(
        `unsupported content type "${contentType ?? "unknown"}"`,
        "WEB_UNSUPPORTED_CONTENT_TYPE",
      );
    }
    const declared = response.headers.get("content-length");
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > this.#limits.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new WebError(
          `response exceeds the maximum of ${this.#limits.maxResponseBytes} bytes`,
          "WEB_FETCH_TOO_LARGE",
        );
      }
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncatedByBytes = false;
    if (reader !== undefined) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        const remaining = this.#limits.maxResponseBytes - total;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
          }
          truncatedByBytes = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoder = decoderForCharset(parseCharset(contentType));
    const decoded = decoder.decode(bytes, { stream: truncatedByBytes });
    const truncatedByChars = decoded.length > this.#limits.maxBodyChars;
    const content = truncatedByChars
      ? decoded.slice(0, this.#limits.maxBodyChars)
      : decoded;
    return {
      url: finalUrl.toString(),
      statusCode: response.status,
      body: { kind, content },
      truncated: truncatedByBytes || truncatedByChars,
    };
  }
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
};

/** Decodes common HTML entities (named and numeric). */
export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, code: string) => {
      const lower = code.toLowerCase();
      if (lower.startsWith("#x")) {
        const value = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(value) ? String.fromCodePoint(value) : match;
      }
      if (lower.startsWith("#")) {
        const value = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(value) ? String.fromCodePoint(value) : match;
      }
      return HTML_ENTITIES[lower] ?? match;
    },
  );
}

/**
 * Conservative HTML→markdown conversion for model consumption. Removes
 * script/style/non-visible containers, keeps headings, links, lists, fenced
 * code blocks and paragraphs, then strips any remaining tags.
 */
export function htmlToMarkdown(html: string): string {
  let out = html;
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(
    /<(script|style|noscript|template|iframe|object|embed|svg|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    "",
  );
  out = out.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "");
  out = out.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi,
    (_match, body: string) => {
      const text = decodeHtmlEntities(body.replace(/<[^>]+>/g, "")).trimEnd();
      return `\n\n\`\`\`\n${text}\n\`\`\`\n\n`;
    },
  );
  out = out.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi,
    (_match, level: string, body: string) => {
      const text = inlineMarkdown(body).trim();
      return text === ""
        ? "\n\n"
        : `\n\n${"#".repeat(Number(level))} ${text}\n\n`;
    },
  );
  out = out.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_match, href: string, body: string) => {
      const text = inlineMarkdown(body).trim();
      const url = decodeHtmlEntities(href).trim();
      if (text === "") return url;
      return `[${text}](${url})`;
    },
  );
  out = out.replace(
    /<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi,
    (_match, body: string) => {
      const text = inlineMarkdown(body).replace(/\s+/g, " ").trim();
      return text === "" ? "\n" : `\n- ${text}\n`;
    },
  );
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<hr\b[^>]*>/gi, "\n\n---\n\n");
  out = out.replace(
    /<\/?(?:p|div|section|article|main|header|footer|aside|nav|table|thead|tbody|tr|td|th|ul|ol|blockquote|figure|figcaption)\b[^>]*>/gi,
    "\n",
  );
  out = inlineMarkdown(out);
  out = stripRemainingTags(out);
  out = decodeHtmlEntities(out);
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

function inlineMarkdown(input: string): string {
  return input
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_match, body: string) => {
      const text = decodeHtmlEntities(body.replace(/<[^>]+>/g, ""));
      return text === "" ? "" : `\`${text.replace(/`/g, "'")}\``;
    })
    .replace(
      /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)\s*>/gi,
      (_match, body: string) => {
        const text = stripRemainingTags(body).trim();
        return text === "" ? "" : `**${text}**`;
      },
    )
    .replace(
      /<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)\s*>/gi,
      (_match, body: string) => {
        const text = stripRemainingTags(body).trim();
        return text === "" ? "" : `*${text}*`;
      },
    );
}

function stripRemainingTags(input: string): string {
  return input.replace(/<[^>]*>/g, "");
}
