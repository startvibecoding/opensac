/**
 * The OpenSAC-configured search capability. It is controlled by the local
 * web-search settings/session switch.
 */
export const hostedToolWebSearch = "web_search";
/**
 * An internal name for the native OpenAI Responses capability. Its wire type is
 * still "web_search".
 */
export const hostedToolOpenAIResponsesWebSearch = "openai_responses_web_search";
export const hostedToolWebSearchAnthropicMessages = "web_search_20250305";
export const hostedToolImageGeneration = "image_generation";
/** DeepSeek's Anthropic-compatible endpoint declares its own hosted web tools. */
export const hostedToolDeepSeekWebSearch = "deepseek_web_search";
export const hostedToolDeepSeekReadURL = "deepseek_read_url";

const deepSeekReservedHostedToolNames: Record<string, boolean> = {
  find: true,
  search: true,
  open: true,
  open_page: true,
  find_in_page: true,
};

/** Reports whether a client tool name conflicts with DeepSeek hosted web tools. */
export function isDeepSeekReservedHostedToolName(name: string): boolean {
  return deepSeekReservedHostedToolNames[name.trim()] === true;
}

/** Returns the client tool names reserved by DeepSeek hosted web tools. */
export function deepSeekReservedHostedToolNamesList(): string[] {
  return ["find", "search", "open", "open_page", "find_in_page"];
}

/**
 * Maps a provider-neutral hosted tool name to its provider-specific wire type.
 * The mapping depends on the API family, not the vendor name.
 */
export function hostedToolType(providerType: string, name: string): string {
  switch (name) {
    case hostedToolWebSearch:
      switch (providerType) {
        case "responses":
        case "openai-responses":
          return hostedToolWebSearch;
        case "messages":
        case "anthropic-messages":
          return hostedToolWebSearchAnthropicMessages;
      }
      break;
    case hostedToolOpenAIResponsesWebSearch:
      switch (providerType) {
        case "responses":
        case "openai-responses":
          return hostedToolWebSearch;
      }
      break;
    case hostedToolDeepSeekWebSearch:
    case hostedToolDeepSeekReadURL:
      switch (providerType) {
        case "messages":
        case "anthropic-messages":
        case "responses":
        case "openai-responses":
          return name;
      }
      break;
    case hostedToolImageGeneration:
      switch (providerType) {
        case "responses":
        case "openai-responses":
          return hostedToolImageGeneration;
      }
      break;
  }
  return "";
}

/**
 * Retained for callers that only need the historical web_search mapping.
 */
export function hostedWebSearchToolType(
  providerType: string,
  name: string,
): string {
  return hostedToolType(providerType, name);
}
