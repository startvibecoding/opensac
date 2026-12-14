// Read-only dshmarket catalog discovery.
//
// dshmarket (https://dshmarket.com) publishes the community catalog consumed by
// its own visual market as `plugins.json` (the awesome-dsh-plugin catalog).
// OpenSAC only reads that catalog: it never imports or executes a catalog
// entry, never owns a market UI, and never implements a second installer or
// trust store. Installing a catalog entry resolves its npm package name and
// forwards to the existing `installPluginPackage` management path.
//
// The catalog is untrusted external input. Parsing normalizes it into a small,
// safe projection: entries with no usable name/category are skipped, remote
// URLs must be http(s) without credentials, npm package names are validated,
// and local catalog paths never leave the Core projection.

import { basename, isAbsolute, join, resolve } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import { expandHome } from "../../platform/platform.ts";
import type { Settings } from "../../config/settings.ts";
import {
  installPluginPackage,
  type PluginInstallResult,
} from "./management.ts";

/** Default public dshmarket catalog (same file the market's snapshot uses). */
export const DSH_MARKET_CATALOG_URL =
  "https://awesome-dsh-plugin.com/plugins.json";

/** Default number of entries returned by one search. */
export const DSH_MARKET_DEFAULT_LIMIT = 50;

/** Maximum number of entries returned by one search. */
export const DSH_MARKET_MAX_LIMIT = 200;

/** Maximum catalog response/file size accepted by the reader. */
export const DSH_MARKET_MAX_CATALOG_BYTES = 64 * 1024 * 1024;

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_DESCRIPTION_CHARS = 4000;
const MAX_CATEGORIES = 24;
const MAX_CAPABILITIES = 32;
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** One normalized catalog entry exposed by the Core. */
export interface DshMarketEntryView {
  /** Stable catalog id (`owner/name`, or `name` without an owner). */
  id: string;
  name: string;
  owner: string;
  /** Public repository URL, or empty when the catalog omitted an unsafe one. */
  url: string;
  categories: string[];
  description: Record<string, string>;
  npm: string | null;
  version: string | null;
  stars: number | null;
  downloads: number | null;
  deprecated: boolean;
  replacement: string | null;
  capabilities: string[];
  /** True when OpenSAC can forward this entry to its npm installer. */
  installable: boolean;
  /** The npm package name used for installation, or null. */
  installSource: string | null;
  /** Why an entry is not installable; empty when installable. */
  installReason: string;
  page: string | null;
  icon: string | null;
}

/** Catalog metadata and one page of search results. */
export interface DshMarketSearchResult {
  available: boolean;
  source: { kind: "url" | "file"; label: string } | null;
  updated: string;
  catalogCount: number;
  matched: number;
  offset: number;
  limit: number;
  categories: Record<string, Record<string, string>>;
  entries: DshMarketEntryView[];
}

/** Request accepted by the Core dshmarket search method. */
export interface DshMarketSearchInput {
  query?: string;
  category?: string;
  limit?: number;
  offset?: number;
  refresh?: boolean;
}

/** Request accepted by the Core dshmarket install method. */
export interface DshMarketInstallInput {
  name?: string;
  npm?: string;
}

/** Install result plus the catalog entry that produced it. */
export type DshMarketInstallResult = PluginInstallResult & {
  market: {
    id: string;
    name: string;
    owner: string;
    npm: string | null;
    url: string;
    version: string | null;
  };
};

/** Read-only catalog search + install-forwarding controller. */
export interface DshMarketController {
  search(input: DshMarketSearchInput): Promise<DshMarketSearchResult>;
  install(input: DshMarketInstallInput): Promise<DshMarketInstallResult>;
}

/** Construction options for the dshmarket controller. */
export interface DshMarketControllerOptions {
  settings: Settings;
  /** Injectable fetch for tests and restricted runtimes. */
  fetch?: typeof fetch;
  /** Injectable clock for deterministic cache tests. */
  now?: () => number;
  /** In-memory catalog cache TTL for URL sources. */
  cacheTtlMs?: number;
  /** Fetch timeout. */
  timeoutMs?: number;
  /** Injectable install step; defaults to the existing management owner. */
  installPlugin?: (spec: string) => PluginInstallResult;
}

interface ResolvedSource {
  kind: "url" | "file";
  value: string;
  label: string;
  cacheKey: string;
}

interface NormalizedCatalog {
  updated: string;
  categories: Record<string, Record<string, string>>;
  entries: DshMarketEntryView[];
  skipped: number;
}

interface CachedCatalog {
  stamp: string;
  loadedAt: number;
  catalog: NormalizedCatalog;
}

/** Creates the settings-backed read-only dshmarket controller. */
export function createDshMarketController(
  options: DshMarketControllerOptions,
): DshMarketController {
  const { settings } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const installPlugin =
    options.installPlugin ?? ((spec: string) => installPluginPackage(spec));
  const cache = new Map<string, CachedCatalog>();

  const load = async (
    source: ResolvedSource,
    refresh: boolean,
  ): Promise<NormalizedCatalog> => {
    if (source.kind === "file") {
      const file = resolveCatalogFile(source.value);
      let stamp = "";
      try {
        const info = nodeRuntime.statSync(file);
        stamp = `${String(info.mtime?.getTime?.() ?? "")}:${String(info.size ?? "")}`;
      } catch {
        throw new Error(
          `dshmarket catalog file cannot be read: ${basename(file)}`,
        );
      }
      const cached = cache.get(source.cacheKey);
      if (!refresh && cached !== undefined && cached.stamp === stamp) {
        return cached.catalog;
      }
      const info = nodeRuntime.statSync(file);
      if ((info.size ?? 0) > DSH_MARKET_MAX_CATALOG_BYTES) {
        throw new Error(
          `dshmarket catalog exceeds the ${DSH_MARKET_MAX_CATALOG_BYTES} byte limit`,
        );
      }
      const text = nodeRuntime.readTextFileSync(file);
      if (text.length > DSH_MARKET_MAX_CATALOG_BYTES) {
        throw new Error(
          `dshmarket catalog exceeds the ${DSH_MARKET_MAX_CATALOG_BYTES} byte limit`,
        );
      }
      const catalog = normalizeCatalog(parseJson(text, "catalog file"));
      cache.set(source.cacheKey, { stamp, loadedAt: now(), catalog });
      return catalog;
    }
    const cached = cache.get(source.cacheKey);
    if (
      !refresh &&
      cached !== undefined &&
      now() - cached.loadedAt < cacheTtlMs
    ) {
      return cached.catalog;
    }
    if (fetchImpl === undefined) {
      throw new Error("dshmarket catalog fetch is unavailable");
    }
    const response = await fetchImpl(source.value, {
      headers: {
        accept: "application/json",
        "user-agent": "opensac-dshmarket",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(
        `dshmarket catalog request failed: HTTP ${String(response.status)}`,
      );
    }
    const text = await response.text();
    if (text.length > DSH_MARKET_MAX_CATALOG_BYTES) {
      throw new Error(
        `dshmarket catalog exceeds the ${DSH_MARKET_MAX_CATALOG_BYTES} byte limit`,
      );
    }
    const catalog = normalizeCatalog(parseJson(text, "catalog response"));
    cache.set(source.cacheKey, {
      stamp: String(now()),
      loadedAt: now(),
      catalog,
    });
    return catalog;
  };

  const search = async (
    input: DshMarketSearchInput,
  ): Promise<DshMarketSearchResult> => {
    const limit = normalizeLimit(input.limit);
    const offset = normalizeOffset(input.offset);
    const source = resolveSource(settings);
    if (source === undefined) {
      return {
        available: false,
        source: null,
        updated: "",
        catalogCount: 0,
        matched: 0,
        offset,
        limit,
        categories: {},
        entries: [],
      };
    }
    const catalog = await load(source, input.refresh === true);
    const query = (input.query ?? "").trim();
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const category = (input.category ?? "").trim();
    const matches = catalog.entries.filter((entry) => {
      if (category !== "" && !entry.categories.includes(category)) return false;
      if (terms.length === 0) return true;
      const haystack = [
        entry.name,
        entry.owner,
        entry.npm ?? "",
        ...entry.categories,
        ...Object.values(entry.description),
      ]
        .join("\n")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    matches.sort((left, right) => compareEntries(left, right, query, terms));
    return {
      available: true,
      source: { kind: source.kind, label: source.label },
      updated: catalog.updated,
      catalogCount: catalog.entries.length,
      matched: matches.length,
      offset,
      limit,
      categories: cloneCategories(catalog.categories),
      entries: matches.slice(offset, offset + limit).map(cloneEntry),
    };
  };

  const resolveEntry = async (
    input: DshMarketInstallInput,
  ): Promise<DshMarketEntryView> => {
    const name = (input.name ?? "").trim();
    const npm = (input.npm ?? "").trim();
    if (name === "" && npm === "") {
      throw new Error("dshmarket entry name or npm is required");
    }
    const source = resolveSource(settings);
    if (source === undefined) {
      throw new Error("dshmarket catalog source is disabled");
    }
    const catalog = await load(source, false);
    const matches = catalog.entries.filter((entry) => {
      if (npm !== "") {
        return (
          entry.npm !== null && entry.npm.toLowerCase() === npm.toLowerCase()
        );
      }
      const lower = name.toLowerCase();
      return (
        entry.id.toLowerCase() === lower || entry.name.toLowerCase() === lower
      );
    });
    if (matches.length === 0) {
      throw new Error(`dshmarket entry not found: ${name || npm}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `dshmarket entry is ambiguous: ${name || npm}; use its npm package name`,
      );
    }
    return matches[0]!;
  };

  const install = async (
    input: DshMarketInstallInput,
  ): Promise<DshMarketInstallResult> => {
    const entry = await resolveEntry(input);
    if (entry.deprecated) {
      throw new Error(
        `dshmarket entry ${entry.name} is deprecated${entry.replacement === null ? "" : `; replacement: ${entry.replacement}`}`,
      );
    }
    if (!entry.installable || entry.installSource === null) {
      throw new Error(
        `dshmarket entry ${entry.name} is not installable through OpenSAC: ${entry.installReason}`,
      );
    }
    const result = installPlugin(entry.installSource);
    return {
      ...result,
      market: {
        id: entry.id,
        name: entry.name,
        owner: entry.owner,
        npm: entry.npm,
        url: entry.url,
        version: entry.version,
      },
    };
  };

  return { search, install };
}

function resolveSource(settings: Settings): ResolvedSource | undefined {
  const config = settings.dshMarket;
  if (config?.enabled === false) return undefined;
  const fileRaw = (config?.catalogFile ?? "").trim();
  if (fileRaw !== "") {
    const expanded = expandHome(fileRaw);
    const absolute = isAbsolute(expanded) ? expanded : resolve(expanded);
    return {
      kind: "file",
      value: absolute,
      label: basename(absolute) || "local catalog",
      cacheKey: `file:${absolute}`,
    };
  }
  const urlRaw = (config?.catalogUrl ?? "").trim() || DSH_MARKET_CATALOG_URL;
  let url: URL;
  try {
    url = new URL(urlRaw);
  } catch {
    throw new Error("dshMarket.catalogUrl is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("dshMarket.catalogUrl must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("dshMarket.catalogUrl must not contain credentials");
  }
  return {
    kind: "url",
    value: url.href,
    label: url.pathname === "/" ? url.host : `${url.host}${url.pathname}`,
    cacheKey: `url:${url.href}`,
  };
}

function resolveCatalogFile(file: string): string {
  try {
    if (nodeRuntime.statSync(file).isDirectory) {
      return join(file, "plugins.json");
    }
  } catch {
    // The missing path is reported by the caller's stat below.
  }
  return file;
}

function normalizeCatalog(raw: unknown): NormalizedCatalog {
  if (!isRecord(raw) || !Array.isArray(raw["plugins"])) {
    throw new Error("dshmarket catalog must contain a plugins array");
  }
  const categories = normalizeCategories(raw["categories"]);
  const entries: DshMarketEntryView[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of raw["plugins"]) {
    const entry = normalizeEntry(item);
    if (entry === null || seen.has(entry.id)) {
      skipped += 1;
      continue;
    }
    seen.add(entry.id);
    entries.push(entry);
  }
  return {
    updated: typeof raw["updated"] === "string" ? raw["updated"].trim() : "",
    categories,
    entries,
    skipped,
  };
}

function normalizeCategories(
  raw: unknown,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!isRecord(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const labels: Record<string, string> = {};
    for (const [lang, label] of Object.entries(value)) {
      if (typeof label === "string" && label.trim() !== "") {
        labels[lang] = label.trim().slice(0, 160);
      }
    }
    if (Object.keys(labels).length > 0) out[id] = labels;
  }
  return out;
}

function normalizeEntry(raw: unknown): DshMarketEntryView | null {
  if (!isRecord(raw)) return null;
  const name = stringField(raw["name"], 200);
  if (name === "") return null;
  const owner = stringField(raw["owner"], 160);
  const categories = normalizeStringList(raw["category"], MAX_CATEGORIES, 80);
  if (categories.length === 0) return null;
  const npmRaw = stringField(raw["npm"], 214);
  const npm = npmRaw !== "" && NPM_NAME_RE.test(npmRaw) ? npmRaw : null;
  const description = normalizeDescription(raw["description"]);
  const capabilities = normalizeStringList(
    raw["capabilities"],
    MAX_CAPABILITIES,
    80,
  );
  const deprecated = raw["deprecated"] === true;
  const replacement = stringField(raw["replacement"], 200) || null;
  const installable = npm !== null;
  return {
    id: owner === "" ? name : `${owner}/${name}`,
    name,
    owner,
    url: safeHttpUrl(raw["url"]) ?? "",
    categories,
    description,
    npm,
    version: stringField(raw["version"], 120) || null,
    stars: finiteNonNegative(raw["stars"]),
    downloads: finiteNonNegative(raw["downloads"]),
    deprecated,
    replacement,
    capabilities,
    installable,
    installSource: npm,
    installReason: installable
      ? ""
      : "no npm package in the dshmarket catalog; OpenSAC installs local directories and npm specs only",
    page: safeHttpUrl(raw["page"]),
    icon: safeHttpUrl(raw["icon"]),
  };
}

function normalizeDescription(raw: unknown): Record<string, string> {
  if (typeof raw === "string") {
    const text = raw.trim().slice(0, MAX_DESCRIPTION_CHARS);
    return text === "" ? {} : { en: text };
  }
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [lang, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    const text = value.trim().slice(0, MAX_DESCRIPTION_CHARS);
    if (text !== "") out[lang] = text;
  }
  return out;
}

function normalizeStringList(
  raw: unknown,
  maxItems: number,
  maxChars: number,
): string[] {
  const values = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const value of values) {
    const text = stringField(value, maxChars);
    if (text !== "" && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "") return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `dshmarket ${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function compareEntries(
  left: DshMarketEntryView,
  right: DshMarketEntryView,
  query: string,
  terms: string[],
): number {
  const leftScore = relevanceScore(left, query, terms);
  const rightScore = relevanceScore(right, query, terms);
  if (leftScore !== rightScore) return leftScore - rightScore;
  const leftStars = left.stars ?? -1;
  const rightStars = right.stars ?? -1;
  if (leftStars !== rightStars) return rightStars - leftStars;
  const leftDownloads = left.downloads ?? -1;
  const rightDownloads = right.downloads ?? -1;
  if (leftDownloads !== rightDownloads) return rightDownloads - leftDownloads;
  const nameOrder = left.name.localeCompare(right.name);
  if (nameOrder !== 0) return nameOrder;
  return left.owner.localeCompare(right.owner);
}

function relevanceScore(
  entry: DshMarketEntryView,
  query: string,
  terms: string[],
): number {
  if (terms.length === 0 || query === "") return 0;
  const lower = query.toLowerCase();
  const names = [entry.name, entry.npm ?? ""].map((value) =>
    value.toLowerCase(),
  );
  if (names.includes(lower)) return 0;
  if (names.some((value) => value.startsWith(lower))) return 1;
  if (names.some((value) => terms.every((term) => value.includes(term)))) {
    return 2;
  }
  return 3;
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return DSH_MARKET_DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("dshmarket limit must be a positive integer");
  }
  return Math.min(value, DSH_MARKET_MAX_LIMIT);
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("dshmarket offset must be a non-negative integer");
  }
  return value;
}

function cloneEntry(entry: DshMarketEntryView): DshMarketEntryView {
  return {
    ...entry,
    categories: [...entry.categories],
    description: { ...entry.description },
    capabilities: [...entry.capabilities],
  };
}

function cloneCategories(
  categories: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [id, labels] of Object.entries(categories)) {
    out[id] = { ...labels };
  }
  return out;
}

function stringField(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, maxChars);
}

function finiteNonNegative(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
