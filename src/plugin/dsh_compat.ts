// Minimal dsh host-service compatibility for Cordis plugin packages.
//
// dsh packages (for example dsh-market) inject `webServer`, `loader`, `version`
// and `directory` from the dsh host. OpenSAC keeps its own Core projection, but
// exposes these narrow services so a trusted standard dsh Cordis package can
// activate and register its HTTP routes on the same Core listener.
//
// This is deliberately a compatibility view, not a second web framework:
//   - `webServer` stores exact/prefix routes and forwards matched requests to
//     the raw Node IncomingMessage / ServerResponse carried by the Core server.
//   - `loader` projects the plugins the PluginLoader has mounted as the
//     `entries()` view dsh packages inspect.
//   - `@deepseek-ai/schemastery` resolves to a tiny schema-builder shim when
//     an installed package omitted the optional peer dependency. The shim only
//     supports the builder methods used by package Config declarations.

import { registerHooks } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Service, type Context } from "@deepseek-ai/cordis";
import { runtime as nodeRuntime } from "../platform/runtime.ts";

/** dsh host version advertised to compatibility packages. */
export const DSH_COMPAT_VERSION = "0.3.0-rc.2";

/** One registered route as dsh's WebServer expects it. */
export interface DshWebRoute {
  kind: "exact" | "prefix";
  path: string;
  handler?: (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: unknown,
  ) => void | Promise<void>;
  resource?: (request: Request, peer?: unknown) => Promise<Response>;
  auth?: unknown;
}

/** The minimal loader entry shape dsh packages inspect. */
export interface DshLoaderEntry {
  options: {
    id?: string | number;
    name?: string;
    config?: unknown;
  };
  fiber?: { state?: number; uid?: number | null };
  disabled?: boolean;
}

const SCHEMASTERY_SHIM_SOURCE = `
const createSchema = (type, meta = {}) => {
  const schema = function (value) {
    let out = value;
    if (out === undefined || out === null) {
      if (Object.prototype.hasOwnProperty.call(meta, "default")) {
        const fallback = meta.default;
        out = typeof fallback === "function" ? fallback() : fallback;
      } else if (type === "object") {
        out = {};
      }
    }
    return out;
  };
  schema.type = type;
  schema.meta = meta;
  schema["~standard"] = {
    version: 1,
    vendor: "opensac-dsh-compat",
    validate(value) {
      try {
        return { value: schema(value) };
      } catch (error) {
        return {
          issues: [
            {
              message: error instanceof Error ? error.message : String(error),
              path: [],
            },
          ],
        };
      }
    },
  };
  const chain = (name) => (...args) => {
    meta[name] = args.length === 0 ? true : args[0];
    return schema;
  };
  for (const name of [
    "required",
    "loose",
    "volatile",
    "hidden",
    "deprecated",
    "role",
    "description",
    "comment",
    "link",
    "pattern",
    "min",
    "max",
    "step",
    "disabled",
    "collapse",
  ]) {
    schema[name] = chain(name);
  }
  schema.default = (value) => {
    meta.default = value;
    return schema;
  };
  schema.extra = (key, value) => {
    meta[key] = value;
    return schema;
  };
  schema.toJSON = () => ({ type, meta });
  schema.toString = () => type;
  return schema;
};

const z = {
  any: () => createSchema("any"),
  never: () => createSchema("never"),
  const: (value) => {
    const schema = createSchema("const", { default: value });
    schema.value = value;
    return schema;
  },
  string: () => createSchema("string"),
  number: () => createSchema("number"),
  natural: () => createSchema("number"),
  percent: () => createSchema("number"),
  boolean: () => createSchema("boolean"),
  function: () => createSchema("function"),
  array: (inner) => createSchema("array", { inner }),
  dict: (inner, key) => createSchema("dict", { inner, key }),
  object: (dict) => createSchema("object", { dict }),
  union: (list) => createSchema("union", { list }),
  intersect: (list) => createSchema("intersect", { list }),
  tuple: (list) => createSchema("tuple", { list }),
  transform: (inner, callback) =>
    createSchema("transform", { inner, callback }),
  lazy: (callback) => createSchema("lazy", { callback }),
  is: (constructor) => createSchema("is", { constructor }),
  date: () => createSchema("date"),
  regExp: () => createSchema("regExp"),
  arrayBuffer: () => createSchema("arrayBuffer"),
  bitset: (bits) => createSchema("bitset", { bits }),
};

export default z;
`;

const SCHEMASTERY_URL = `data:text/javascript;base64,${Buffer.from(
  SCHEMASTERY_SHIM_SOURCE,
  "utf8",
).toString("base64")}`;

let hooksInstalled = false;

/**
 * Installs a process-wide ESM resolve fallback for dsh optional peer modules
 * that OpenSAC's compatibility layer supplies. A real installed package always
 * wins: the hook only runs after normal resolution fails.
 */
export function ensureDshModuleCompatHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  try {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context);
        } catch (error) {
          if (specifier === "@deepseek-ai/schemastery") {
            return {
              url: SCHEMASTERY_URL,
              shortCircuit: true,
              format: "module",
            };
          }
          throw error;
        }
      },
    });
  } catch {
    // Running on a Node build without synchronous module hooks: real packages
    // still resolve; only the optional-peer fallback is unavailable.
  }
}

/**
 * Browser-side dsh `webServer` registration view over the Core HTTP listener.
 * Route handlers keep Node's native `(req, res)` contract, which is what real
 * dsh packages write against.
 */
export class DshWebServerCompat extends Service {
  readonly _exact = new Map<string, DshWebRoute>();
  readonly _prefixes = new Map<string, DshWebRoute>();
  readonly _upgrades = new Map<string, unknown>();
  _fallback: DshWebRoute | undefined;
  readonly _indexTaps: Array<(html: string) => string> = [];

  constructor(ctx: Context) {
    super(ctx, "webServer");
  }

  get port(): number | undefined {
    return undefined;
  }

  get host(): string {
    return "127.0.0.1";
  }

  get protocol(): "http:" | "https:" {
    return "http:";
  }

  getOrigin(): string {
    return "";
  }

  register(route: DshWebRoute): () => void {
    if (
      route === null ||
      typeof route !== "object" ||
      (route.kind !== "exact" && route.kind !== "prefix") ||
      typeof route.path !== "string" ||
      route.path === ""
    ) {
      throw new TypeError("webserver: route registration needs kind, path");
    }
    const table = route.kind === "exact" ? this._exact : this._prefixes;
    if (table.has(route.path)) {
      throw new Error(
        `webserver: duplicate ${route.kind} route "${route.path}"`,
      );
    }
    table.set(route.path, route);
    return () => {
      if (table.get(route.path) === route) table.delete(route.path);
    };
  }

  registerUpgrade(route: { path: string }): () => void {
    if (typeof route?.path !== "string" || route.path === "") {
      throw new TypeError("webserver: upgrade route needs a path");
    }
    if (this._upgrades.has(route.path)) {
      throw new Error(`webserver: duplicate upgrade route "${route.path}"`);
    }
    this._upgrades.set(route.path, route);
    return () => {
      this._upgrades.delete(route.path);
    };
  }

  registerFallback(fallback: unknown): () => void {
    if (typeof fallback === "function") {
      this._fallback = {
        kind: "prefix",
        path: "/",
        handler: fallback as DshWebRoute["handler"],
      };
    } else if (fallback !== null && typeof fallback === "object") {
      this._fallback = {
        kind: "prefix",
        path: "/",
        ...(fallback as Omit<DshWebRoute, "kind" | "path">),
      };
    } else {
      throw new TypeError("webserver: fallback must be a handler or resource");
    }
    return () => {
      this._fallback = undefined;
    };
  }

  tapIndex(transform: (html: string) => string): () => void {
    this._indexTaps.push(transform);
    return () => {
      const index = this._indexTaps.indexOf(transform);
      if (index !== -1) this._indexTaps.splice(index, 1);
    };
  }

  applyIndexTaps(html: string): string {
    let out = html;
    for (const transform of this._indexTaps) out = transform(out);
    return out;
  }

  collectIndexInjections(): unknown[] {
    return [];
  }

  renderIndex(html: string): string {
    return this.applyIndexTaps(html);
  }

  readResource(): Promise<Response> {
    return Promise.resolve(new Response(null, { status: 404 }));
  }

  /** Matches and executes one registered route against the raw Node response. */
  async handleRequest(request: Request): Promise<boolean> {
    const pathname = new URL(request.url).pathname;
    const route = this._match(pathname);
    if (route === undefined) return false;
    const exchange = nodeRuntime.nodeHttpExchange(request);
    if (exchange === undefined) return false;
    const req = exchange.req as IncomingMessage;
    const res = exchange.res as ServerResponse;
    try {
      if (route.resource !== undefined) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return true;
        }
        const response = await route.resource(request);
        await writeFetchResponse(res, response, request.method === "HEAD");
      } else if (route.handler !== undefined) {
        await route.handler(req, res);
      } else {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
      }
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, {
          "content-type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return true;
  }

  _match(pathname: string): DshWebRoute | undefined {
    const exact = this._exact.get(pathname);
    if (exact !== undefined) return exact;
    let best: DshWebRoute | undefined;
    for (const [prefix, route] of this._prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
      if (best === undefined || prefix.length > best.path.length) {
        best = route;
      }
    }
    return best ?? this._fallback;
  }
}

/** Minimal dsh `connection` admission view for host compatibility plugins. */
export function createDshConnectionCompat(): Record<string, unknown> {
  return {
    trustedHosts: [] as string[],
    authentication: {
      describe: () => ({ authenticated: true }),
    },
    requestRejection: () => undefined,
    admit: () => ({ peer: {} }),
  };
}

/** Minimal dsh `loader` view backed by the plugins the OpenSAC loader mounted. */
export class DshLoaderCompat extends Service {
  readonly _entries = new Map<string, DshLoaderEntry>();

  constructor(ctx: Context) {
    super(ctx, "loader");
  }

  entries(): DshLoaderEntry[] {
    return [...this._entries.values()];
  }

  setEntry(id: string, entry: DshLoaderEntry): void {
    this._entries.set(id, entry);
  }

  removeEntry(id: string): void {
    this._entries.delete(id);
  }

  clear(): void {
    this._entries.clear();
  }

  async await(): Promise<void> {}

  resolve(id: string): DshLoaderEntry | undefined {
    for (const entry of this._entries.values()) {
      if (entry.options.id === id || entry.options.name === id) return entry;
    }
    return undefined;
  }
}

async function writeFetchResponse(
  res: ServerResponse,
  response: Response,
  head: boolean,
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body === null || head) {
    await response.body?.cancel();
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    res.write(Buffer.from(chunk.value));
  }
  res.end();
}
