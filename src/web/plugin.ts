// Built-in web capability plugin: provider resolution and the tool contribution.
//
// The built-in provider set mirrors dsh's default bundle: anonymous HTTP(S)
// fetch plus DeepSeek-native search over an Anthropic-compatible Messages
// endpoint with `web_search_20250305`. Provider credentials reuse the selected
// OpenSAC provider (or `webSearch.apiKey` / `DEEPSEEK_API_KEY`).

import type { Context } from "@deepseek-ai/cordis";
import {
  isWebSearchEnabled,
  resolveKey,
  resolveKeyValue,
  resolveProviderConfig,
  type Settings,
  type WebSearchSettings,
} from "../config/settings.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { resolveAdapterConfig } from "../provider/vendor.ts";
import { OPEN_SAC_CAPABILITIES_SERVICE } from "../plugin/services.ts";
import type { RegistryContribution } from "../tools/contribution.ts";
import type { Registry } from "../tools/tool.ts";
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MODEL,
  DeepSeekSearchProvider,
} from "./deepseek_search.ts";
import { WebRuntime } from "./runtime.ts";
import {
  createHttpFetchProvider,
  formatFetchOutput,
  formatSearchOutput,
} from "./tools.ts";
import { WebFetchTool, WebSearchTool } from "./tools.ts";

/** Stable id shared by the web tool contribution and the built-in row. */
export const WEB_TOOLS_PLUGIN_ID = "builtin:web-tools";

/** Management projection of the compiled-in web capability. */
export const WEB_TOOLS_PLUGIN = {
  id: WEB_TOOLS_PLUGIN_ID,
  contributes: ["tools"] as const,
  reason: "settings.json webSearch.enabled",
} as const;

/** Resolved search-provider configuration from one settings document. */
export interface ResolvedWebSearchConfig {
  providerName: string;
  baseURL: string;
  apiKey: string;
  model: string;
  maxResults?: number;
  maxQueries?: number;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxOutputChars?: number;
}

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function secretValue(raw: string | undefined): string {
  const value = trimmed(raw);
  if (value === "") return "";
  const resolved = resolveKeyValue(value);
  // resolveKeyValue returns the original ${VAR} when the variable is unset.
  if (resolved.startsWith("${") && resolved.endsWith("}")) return "";
  if (resolved.startsWith("!")) return "";
  return resolved;
}

function anthropicBase(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean === "") return DEEPSEEK_DEFAULT_BASE_URL;
  if (/\/v1$/i.test(clean) || /\/messages$/i.test(clean)) return clean;
  return `${clean}/v1`;
}

/**
 * Chooses the search endpoint/key/model. The configured `webSearch.provider`
 * is preferred, then the default provider; a provider is compatible when it is
 * Anthropic-Messages or points at DeepSeek's Anthropic-compatible endpoint.
 */
export function resolveWebSearchConfig(
  settings: Settings,
): ResolvedWebSearchConfig {
  const cfg: WebSearchSettings = settings.webSearch ?? {};
  const candidates: string[] = [];
  const configured = trimmed(cfg.provider);
  if (configured !== "") candidates.push(configured);
  const defaultProvider = trimmed(settings.defaultProvider);
  if (defaultProvider !== "" && !candidates.includes(defaultProvider)) {
    candidates.push(defaultProvider);
  }
  let providerName = "";
  let baseURL = "";
  let apiKey = "";
  for (const candidate of candidates) {
    const key = resolveKey(settings, candidate);
    if (key === "") continue;
    const pc = resolveProviderConfig(candidate, settings);
    const resolved = resolveAdapterConfig(pc);
    const providerBase = trimmed(pc.baseUrl);
    const deepseekHost =
      providerBase.toLowerCase().includes("api.deepseek.com") ||
      candidate.toLowerCase().includes("deepseek");
    const compatible = resolved.api === "anthropic-messages" || deepseekHost;
    if (!compatible) continue;
    providerName = candidate;
    apiKey = key;
    if (deepseekHost) baseURL = DEEPSEEK_DEFAULT_BASE_URL;
    else baseURL = anthropicBase(providerBase);
    break;
  }
  const explicitBase = trimmed(cfg.baseUrl);
  if (explicitBase !== "") {
    baseURL = /\/messages$/i.test(explicitBase)
      ? explicitBase
      : `${explicitBase.replace(/\/+$/, "")}/messages`;
    if (apiKey === "") {
      const keyProvider = providerName || configured || defaultProvider;
      if (keyProvider !== "") apiKey = resolveKey(settings, keyProvider);
    }
  }
  if (baseURL === "") baseURL = DEEPSEEK_DEFAULT_BASE_URL;
  const explicitKey = secretValue(cfg.apiKey);
  if (explicitKey !== "") apiKey = explicitKey;
  if (apiKey === "" && explicitBase === "") {
    const envName = trimmed(cfg.apiKeyEnv) || "DEEPSEEK_API_KEY";
    apiKey = nodeRuntime.env.get(envName) ?? "";
  }
  const model =
    trimmed(cfg.model) ||
    trimmed(settings.defaultModel) ||
    DEEPSEEK_DEFAULT_MODEL;
  return {
    providerName,
    baseURL,
    apiKey,
    model,
    ...(cfg.maxResults === undefined ? {} : { maxResults: cfg.maxResults }),
    ...(cfg.maxQueries === undefined ? {} : { maxQueries: cfg.maxQueries }),
    ...(cfg.searchTimeoutMs === undefined
      ? {}
      : { searchTimeoutMs: cfg.searchTimeoutMs }),
    ...(cfg.fetchTimeoutMs === undefined
      ? {}
      : { fetchTimeoutMs: cfg.fetchTimeoutMs }),
    ...(cfg.maxOutputChars === undefined
      ? {}
      : { maxOutputChars: cfg.maxOutputChars }),
  };
}

export interface WebToolsDependencies {
  fetch?: typeof fetch;
  /** Optional pre-built runtime (tests); skips provider construction. */
  runtime?: WebRuntime;
}

/** Builds the default web runtime for one settings document. */
export function createWebRuntimeFromSettings(
  settings: Settings,
  deps: WebToolsDependencies = {},
): WebRuntime {
  if (deps.runtime !== undefined) return deps.runtime;
  const cfg = resolveWebSearchConfig(settings);
  const runtime = new WebRuntime();
  runtime.registerFetchProvider(
    createHttpFetchProvider({
      ...(cfg.fetchTimeoutMs === undefined
        ? {}
        : { timeoutMs: cfg.fetchTimeoutMs }),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    }),
  );
  runtime.registerSearchProvider(
    new DeepSeekSearchProvider({
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey,
      model: cfg.model,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    }),
  );
  return runtime;
}

/** Creates the named web-tools contribution for one settings document. */
export function createWebToolsContribution(
  settings: Settings,
  deps: WebToolsDependencies = {},
): RegistryContribution {
  const cfg = resolveWebSearchConfig(settings);
  const runtime = createWebRuntimeFromSettings(settings, deps);
  const search = new WebSearchTool(runtime, {
    ...(cfg.maxResults === undefined ? {} : { maxResults: cfg.maxResults }),
    ...(cfg.maxQueries === undefined ? {} : { maxQueries: cfg.maxQueries }),
    ...(cfg.searchTimeoutMs === undefined
      ? {}
      : { timeoutMs: cfg.searchTimeoutMs }),
  });
  const fetchTool = new WebFetchTool(runtime, {
    ...(cfg.fetchTimeoutMs === undefined
      ? {}
      : { timeoutMs: cfg.fetchTimeoutMs }),
    ...(cfg.maxOutputChars === undefined
      ? {}
      : { maxOutputChars: cfg.maxOutputChars }),
  });
  return {
    id: WEB_TOOLS_PLUGIN_ID,
    register(registry: Registry): void {
      if (runtime.fetchReady()) {
        registry.register(fetchTool);
      }
      if (runtime.searchReady()) {
        registry.register(search);
      }
    },
    release(registry: Registry): void {
      registry.remove("web_search");
      registry.remove("web_fetch");
    },
  };
}

export { formatFetchOutput, formatSearchOutput };

export const name = WEB_TOOLS_PLUGIN_ID;
export const inject = [OPEN_SAC_CAPABILITIES_SERVICE];

/** Registers the web capability as a reversible Cordis effect. */
export function apply(ctx: Context): void {
  ctx.effect(() =>
    ctx.opensacCapabilities.register({
      id: WEB_TOOLS_PLUGIN_ID,
      contributes: ["tools"],
      reason: WEB_TOOLS_PLUGIN.reason,
    }),
  );
}

/** Exposed for the builtin row reader; never throws on undefined settings. */
export function isWebToolsEnabled(settings: Settings | undefined): boolean {
  return settings !== undefined && isWebSearchEnabled(settings);
}
