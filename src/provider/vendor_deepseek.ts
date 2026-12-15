import { registerVendorAdapter, SimpleVendorAdapter } from "./vendor.ts";
import { type ToolDefinition } from "./types.ts";

/** Registers the Go vendor_deepseek.go init() adapters. */
export function registerVendorDeepseek(): void {
  registerVendorAdapter(
    new SimpleVendorAdapter("deepseek", ["api.deepseek.com"], "deepseek"),
  );
}

/** Reports whether baseURL targets DeepSeek's official API host. */
export function isDeepSeekBaseURL(baseURL: string): boolean {
  return baseURL.toLowerCase().includes("api.deepseek.com");
}

/** Maps retired DeepSeek model IDs to their canonical official IDs. */
export function normalizeDeepSeekModelID(modelID: string): string {
  switch (modelID.toLowerCase().trim()) {
    case "deepseek-v4-flash":
    case "deepseek-v4-flash-vision-exp":
      return "deepseek-flash";
    default:
      return modelID;
  }
}

/** Returns a provider-safe client tool name for a colliding DeepSeek action. */
export function deepSeekReservedToolAlias(name: string): {
  alias: string;
  ok: boolean;
} {
  switch (name.trim()) {
    case "find":
      return { alias: "find_files", ok: true };
    case "search":
      return { alias: "search_files", ok: true };
    case "open":
      return { alias: "open_file", ok: true };
    case "open_page":
      return { alias: "open_page_tool", ok: true };
    case "find_in_page":
      return { alias: "find_in_page_tool", ok: true };
    default:
      return { alias: "", ok: false };
  }
}

/** Maps reserved canonical client tool names to safe wire names. */
export function deepSeekReservedClientToolAliases(
  tools: ToolDefinition[],
  enabled: boolean,
): Record<string, string> | undefined {
  if (!enabled) return undefined;
  const taken = new Set<string>();
  for (const tool of tools) {
    if (tool.kind === "hosted") continue;
    taken.add(tool.name.trim());
  }
  const aliases: Record<string, string> = {};
  for (const tool of tools) {
    if (tool.kind === "hosted") continue;
    const name = tool.name.trim();
    if (name in aliases) continue;
    const { alias, ok } = deepSeekReservedToolAlias(name);
    if (!ok || alias === "" || taken.has(alias)) continue;
    aliases[name] = alias;
    taken.add(alias);
  }
  return Object.keys(aliases).length > 0 ? aliases : undefined;
}
