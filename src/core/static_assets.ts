// Static asset serving for the Core HTTP transport (the `opensac web` entry).
//
// The Core protocol server owns `/rpc`, `/events`, and `/health`. The WebUI is
// served from the same origin so a browser needs no CORS allowance and no
// proxy. Credentials are a separate concern: a WebSocket upgrade cannot carry
// the Authorization header, so an authenticated Core hands the browser a one-time
// ticket for `/events` instead (`src/core/ticket.ts`, proposal §12.3 finding 2).
// This module is the injection point: it knows how to turn a pathname into a
// `Response` and nothing about the Core protocol, and `CoreServer` consults it
// only after every API route has declined.
//
// It is deliberately small: a path-safe file reader with SPA fallback and cache
// headers. No framework, no template engine.

import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";

/** Resolves one request pathname to a response, or undefined when unhandled. */
export interface CoreStaticAssetHandler {
  /**
   * `request` is supplied by the Core HTTP transport so the SPA fallback can
   * distinguish a browser document navigation from a fetch/XHR/probe request.
   */
  resolve(pathname: string, request?: Request): Promise<Response | undefined>;
}

/** Options for {@link createStaticAssetHandler}. */
export interface StaticAssetOptions {
  /** Served for `/` and for client-side routes without a file on disk. */
  indexFile?: string;
  /** Long-cache header for fingerprinted assets. */
  immutableCacheControl?: string;
  /**
   * Rewrites the entry document before it is served. The `opensac web` entry
   * uses it to stamp the launch working directory into the page metadata; the
   * transform never applies to fingerprinted assets.
   */
  transformIndex?: (html: string) => string;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const DEFAULT_INDEX = "index.html";
const DEFAULT_IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * Builds a handler that serves `root` over HTTP.
 *
 * Path safety: the pathname is decoded, normalized, and rejected when it
 * escapes the root (any `..` segment, an absolute path, or a backslash-separated
 * Windows path). A request for a missing file with no extension falls back to
 * the SPA index so client-side routes survive a reload; a missing *asset*
 * (something with an extension) is a 404 rather than an HTML page.
 */
export function createStaticAssetHandler(
  root: string,
  options: StaticAssetOptions = {},
): CoreStaticAssetHandler {
  const indexFile = options.indexFile ?? DEFAULT_INDEX;
  const immutable = options.immutableCacheControl ?? DEFAULT_IMMUTABLE;
  const transformIndex = options.transformIndex;

  /** Reads and transforms the entry document, or undefined when absent. */
  const readIndex = async (): Promise<string | undefined> => {
    const bytes = await readFile(join(root, indexFile));
    if (bytes === undefined) return undefined;
    const html = new TextDecoder().decode(bytes);
    return transformIndex === undefined ? html : transformIndex(html);
  };

  return {
    async resolve(
      pathname: string,
      request?: Request,
    ): Promise<Response | undefined> {
      const relative = safeRelativePath(pathname);
      if (relative === undefined) return notFound();
      // The entry document is never cached: it references fingerprinted assets,
      // and a cached HTML is what serves a stale deploy. `/` and `/index.html`
      // are the same document, so they are read (and transformed) once.
      if (relative === "" || relative === indexFile) {
        const html = await readIndex();
        return html === undefined ? undefined : htmlResponse(html, "no-store");
      }
      const file = await readFile(join(root, relative));
      if (file !== undefined) {
        return assetResponse(relative, file, immutable);
      }
      if (!hasExtension(relative) && wantsSpaDocument(request)) {
        // Client-side route: the SPA entry owns it. Fetch/XHR/plugin API
        // requests (fetch metadata or JSON Accept) must not receive HTML, or
        // `response.json()` fails with "Unexpected token '<'".
        const html = await readIndex();
        if (html !== undefined) return htmlResponse(html, "no-store");
      }
      return undefined;
    },
  };
}

/** Returns the decoded, root-relative path, or undefined when it escapes. */
function safeRelativePath(pathname: string): string | undefined {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const normalized = decoded.replaceAll("\\", "/");
  if (normalized.startsWith("/")) {
    const trimmed = normalized.slice(1);
    if (trimmed.startsWith("/")) return undefined;
    return rejectTraversal(trimmed);
  }
  return rejectTraversal(normalized);
}

function rejectTraversal(value: string): string | undefined {
  for (const segment of value.split("/")) {
    if (segment === "..") return undefined;
  }
  return value;
}

/**
 * Reports whether this request is a browser document navigation that may fall
 * back to the SPA entry. A missing request keeps the historical fallback for
 * direct handler callers/tests; browsers send `Sec-Fetch-*` metadata that
 * identifies fetch/XHR requests.
 */
function wantsSpaDocument(request: Request | undefined): boolean {
  if (request === undefined) return true;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const dest = (request.headers.get("sec-fetch-dest") ?? "").toLowerCase();
  if (dest !== "") {
    return dest === "document" || dest === "iframe" || dest === "frame";
  }
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  if (accept.includes("text/html")) return true;
  if (accept.includes("application/json")) return false;
  // Older clients, Node fetch, and curl may omit fetch metadata; preserve the
  // historical SPA fallback unless the request explicitly identifies as a
  // browser fetch (`Sec-Fetch-Dest: empty`) or asks for JSON.
  return true;
}

function hasExtension(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.includes(".");
}

async function readFile(path: string): Promise<ArrayBuffer | undefined> {
  try {
    const bytes = await nodeRuntime.readFile(path);
    // Copy into a standalone ArrayBuffer: the runtime's view may be a slice of a
    // pooled buffer, and `Response` needs an exact-length body.
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    return copy;
  } catch {
    return undefined;
  }
}

function assetResponse(
  path: string,
  body: ArrayBuffer,
  immutableCacheControl: string,
): Response {
  const dot = path.lastIndexOf(".");
  const extension = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  const contentType = CONTENT_TYPES[extension] ?? "application/octet-stream";
  const fingerprinted =
    /[.-][0-9a-f]{8,}\./.test(path) ||
    path.startsWith("assets/") ||
    path.startsWith("/assets/");
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": fingerprinted ? immutableCacheControl : "no-cache",
    },
  });
}

/** Builds the HTML response for the entry document (or its SPA fallback). */
function htmlResponse(html: string, cacheControl: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": CONTENT_TYPES[".html"],
      "cache-control": cacheControl,
    },
  });
}

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
