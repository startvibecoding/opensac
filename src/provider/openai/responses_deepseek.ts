// DeepSeek's official Responses endpoint implements a stateless subset of the
// OpenAI schema. It silently ignores most unsupported top-level parameters but
// rejects several combinations outright. Keep the compatibility rules here so
// request construction and diagnostics cannot drift apart.

import { type ToolDefinition } from "../types.ts";
import {
  deepSeekReservedHostedToolNamesList,
  hostedToolDeepSeekWebSearch,
  hostedToolType,
} from "../hosted_tools.ts";
import {
  deepSeekReservedClientToolAliases,
  deepSeekReservedToolAlias,
  isDeepSeekBaseURL,
  normalizeDeepSeekModelID,
} from "../vendor_deepseek.ts";
import { asJsonRecord } from "../../util/json.ts";
import {
  type ResponsesInputItem,
  type ResponsesRequest,
  type ResponsesTool,
} from "./responses.ts";

export const deepSeekResponsesWebToolTypes = new Set([
  "deepseek_web_search",
  "deepseek_read_url",
]);

export const deepSeekResponsesUnsupportedToolTypes = new Set([
  "web_search_preview",
  "file_search",
  "code_interpreter",
  "computer_use",
  "computer_use_preview",
  "image_generation",
  "mcp",
]);

export interface DeepSeekResponsesHost {
  baseURL?: string;
}

export function isDeepSeekResponsesEndpoint(
  p: DeepSeekResponsesHost | undefined,
): boolean {
  if (p === undefined || p === null) return false;
  return typeof p.baseURL === "string" && isDeepSeekBaseURL(p.baseURL);
}

export function responsesModelIDFor(baseURL: string, modelID: string): string {
  if (!isDeepSeekBaseURL(baseURL)) return modelID;
  return normalizeDeepSeekModelID(modelID);
}

export function responsesToolTypeFor(
  baseURL: string,
  toolType: string,
): string {
  if (!isDeepSeekBaseURL(baseURL)) return toolType;
  switch (toolType) {
    case "web_search":
    case "web_search_preview":
      return hostedToolDeepSeekWebSearch;
    default:
      return toolType;
  }
}

export function deepSeekResponsesHostedWebToolsDeclared(
  baseURL: string,
  tools: ToolDefinition[],
): boolean {
  if (!isDeepSeekBaseURL(baseURL)) return false;
  for (const tool of tools) {
    if (tool.kind !== "hosted") continue;
    let toolType = hostedToolType(tool.providerType ?? "", tool.name);
    if (toolType === "") {
      toolType = (tool.providerType ?? "").trim();
      if (toolType === "") toolType = tool.name;
    }
    toolType = responsesToolTypeFor(baseURL, toolType);
    if (deepSeekResponsesWebToolTypes.has(toolType)) return true;
  }
  return false;
}

export function deepSeekHostedToolAliases(
  baseURL: string,
  tools: ToolDefinition[],
): Record<string, string> | undefined {
  if (!deepSeekResponsesHostedWebToolsDeclared(baseURL, tools)) {
    return undefined;
  }
  return deepSeekReservedClientToolAliases(tools, true);
}

export function deepSeekWireToolCallAliases(
  baseURL: string,
  tools: ToolDefinition[],
): Record<string, string> | undefined {
  const aliases = deepSeekReservedClientToolAliases(
    tools,
    deepSeekResponsesHostedWebToolsDeclared(baseURL, tools),
  );
  if (aliases === undefined) return undefined;
  const inverse: Record<string, string> = {};
  for (const [canonical, wire] of Object.entries(aliases)) {
    inverse[wire] = canonical;
  }
  return inverse;
}

export function deepSeekHostedToolReservedNames(
  baseURL: string,
  tools: ToolDefinition[],
): string[] {
  if (!deepSeekResponsesHostedWebToolsDeclared(baseURL, tools)) return [];
  return [...deepSeekReservedHostedToolNamesList()];
}

export function deepSeekToolChoiceAliases(
  tools: ResponsesTool[],
): Record<string, string> {
  const names = new Set<string>();
  for (const tool of tools) {
    if (tool.type === "function" && (tool.name ?? "") !== "") {
      names.add(tool.name as string);
    }
  }
  const aliases: Record<string, string> = {};
  for (const reserved of deepSeekReservedHostedToolNamesList()) {
    const { alias, ok } = deepSeekReservedToolAlias(reserved);
    if (ok && names.has(alias) && !names.has(reserved)) {
      aliases[reserved] = alias;
    }
  }
  return aliases;
}

function sanitizeDeepSeekResponsesTools(
  tools: ResponsesTool[],
  omit: (field: string, reason: string) => void,
): {
  tools: ResponsesTool[];
  hasWeb: boolean;
  hasCustom: boolean;
  reservedNames: string[];
} {
  const result: ResponsesTool[] = [];
  let hasWeb = false;
  let hasCustom = false;
  const reservedNames: string[] = [];
  for (const tool of tools) {
    const toolType = (tool.type ?? "").trim();
    if (toolType === "function") {
      const name = (tool.name ?? "").trim();
      if (deepSeekReservedHostedToolNamesList().includes(name)) {
        reservedNames.push(name);
      }
      result.push(tool);
    } else if (toolType === "custom") {
      const name = (tool.name ?? "").trim();
      if (name !== "apply_patch") {
        omit(`tools.custom.${name}`, "deepseek_custom_tool_only_apply_patch");
        continue;
      }
      hasCustom = true;
      result.push(tool);
    } else if (deepSeekResponsesWebToolTypes.has(toolType)) {
      hasWeb = true;
      result.push(tool);
    } else {
      omit(`tools.${toolType}`, "deepseek_tool_not_supported");
    }
  }
  return { tools: result, hasWeb, hasCustom, reservedNames };
}

function filterDeepSeekResponsesConflictingClientTools(
  tools: ResponsesTool[],
  reservedNames: Set<string>,
  removeCustom: boolean,
): ResponsesTool[] {
  return tools.filter((tool) => {
    const toolType = (tool.type ?? "").trim();
    if (removeCustom && toolType === "custom") return false;
    if (
      toolType === "function" &&
      reservedNames.has((tool.name ?? "").trim())
    ) {
      return false;
    }
    return true;
  });
}

function namedToolChoice(choice: unknown): string {
  const rec = asJsonRecord(choice);
  if (rec === undefined) return "";
  const name = rec["name"];
  return typeof name === "string" ? name.trim() : "";
}

function renameResponsesToolChoice(choice: unknown, name: string): unknown {
  const rec = asJsonRecord(choice);
  if (rec === undefined) return choice;
  return { ...rec, name };
}

function sanitizeDeepSeekResponsesInput(items: unknown[]): {
  items: unknown[];
  changed: boolean;
} {
  const result: unknown[] = [];
  let changed = false;
  for (const rawItem of items) {
    const item = asJsonRecord(rawItem);
    if (item === undefined) {
      result.push(rawItem);
      continue;
    }
    if (item["type"] === "item_reference") {
      changed = true;
      continue;
    }
    if (item["type"] !== "message" && item["type"] !== undefined) {
      result.push(rawItem);
      continue;
    }
    const content = item["content"];
    if (!Array.isArray(content) || content.length === 0) {
      result.push(rawItem);
      continue;
    }
    const role = typeof item["role"] === "string" ? item["role"] : "user";
    const filtered: unknown[] = [];
    let itemChanged = false;
    for (const rawBlock of content) {
      const block = asJsonRecord(rawBlock);
      if (block === undefined) {
        filtered.push(rawBlock);
        continue;
      }
      if (role === "assistant" && block["type"] === "input_image") {
        itemChanged = true;
        changed = true;
        continue;
      }
      if (block["type"] === "input_file") {
        const fileId = block["file_id"];
        if (typeof fileId !== "string" || fileId.trim() === "") {
          itemChanged = true;
          changed = true;
          continue;
        }
        if (
          "file_url" in block ||
          "file_data" in block ||
          "filename" in block
        ) {
          itemChanged = true;
          changed = true;
          const cleaned = { ...block };
          delete cleaned["file_url"];
          delete cleaned["file_data"];
          delete cleaned["filename"];
          filtered.push(cleaned);
          continue;
        }
      }
      filtered.push(rawBlock);
    }
    if (!itemChanged) {
      result.push(rawItem);
      continue;
    }
    if (filtered.length === 0) {
      changed = true;
      continue;
    }
    result.push({ ...item, content: filtered });
  }
  return { items: result, changed };
}

/**
 * Applies the DeepSeek Responses compatibility profile immediately before JSON
 * serialization. Unsupported stateless fields are removed rather than sent and
 * ignored, and hosted web tools are removed when they conflict with client
 * tools.
 */
export function sanitizeDeepSeekResponsesRequest(
  baseURL: string,
  req: ResponsesRequest,
): Array<Record<string, unknown>> {
  if (!isDeepSeekBaseURL(baseURL)) return [];
  const diagnostics: Array<Record<string, unknown>> = [];
  const omit = (field: string, reason: string): void => {
    diagnostics.push({ field, action: "omitted", reason });
  };

  if (req.store !== undefined) {
    omit("store", "deepseek_stateless_responses");
    req.store = undefined;
  }
  if ((req.previous_response_id ?? "") !== "") {
    omit("previous_response_id", "deepseek_stateless_responses");
    req.previous_response_id = undefined;
  }
  if ((req.conversation ?? "") !== "") {
    omit("conversation", "deepseek_stateless_responses");
    req.conversation = undefined;
  }
  if ((req.truncation ?? "") !== "") {
    omit("truncation", "deepseek_context_overflow_returns_400");
    req.truncation = undefined;
  }
  if (req.background === true) {
    omit("background", "deepseek_background_not_supported");
    req.background = false;
  }
  if ((req.include?.length ?? 0) > 0) {
    omit("include", "deepseek_include_not_supported");
    req.include = undefined;
  }
  if (Object.keys(req.metadata ?? {}).length > 0) {
    omit("metadata", "deepseek_metadata_not_supported");
    req.metadata = undefined;
  }
  if ((req.service_tier ?? "") !== "") {
    omit("service_tier", "deepseek_service_tier_not_supported");
    req.service_tier = undefined;
  }
  if ((req.safety_identifier ?? "") !== "") {
    omit("safety_identifier", "deepseek_safety_identifier_not_supported");
    req.safety_identifier = undefined;
  }
  if (
    (req.prompt_cache_key ?? "") !== "" ||
    (req.prompt_cache_retention ?? "") !== "" ||
    req.prompt_cache_options !== undefined
  ) {
    omit("prompt_cache", "deepseek_automatic_context_cache");
    req.prompt_cache_key = undefined;
    req.prompt_cache_retention = undefined;
    req.prompt_cache_options = undefined;
  }
  if (req.parallel_tool_calls !== undefined) {
    omit("parallel_tool_calls", "deepseek_parallel_tools_always_on");
    req.parallel_tool_calls = undefined;
  }
  if ((req.max_tool_calls ?? 0) > 0) {
    omit("max_tool_calls", "deepseek_max_tool_calls_ignored");
    req.max_tool_calls = undefined;
  }
  if (
    req.reasoning !== undefined &&
    ((req.reasoning.context ?? "") !== "" || (req.reasoning.mode ?? "") !== "")
  ) {
    omit("reasoning.context/reasoning.mode", "deepseek_reasoning_effort_only");
    req.reasoning.context = undefined;
    req.reasoning.mode = undefined;
  }

  const toolsResult = sanitizeDeepSeekResponsesTools(req.tools ?? [], omit);
  let tools = toolsResult.tools;
  const removed = new Set(toolsResult.reservedNames);
  if (
    toolsResult.hasWeb &&
    (toolsResult.hasCustom || toolsResult.reservedNames.length > 0)
  ) {
    if (toolsResult.reservedNames.length > 0) {
      omit(
        `tools.${toolsResult.reservedNames.join(",")}`,
        "deepseek_web_tools_reserved_function_removed",
      );
    }
    if (toolsResult.hasCustom) {
      omit("tools.custom", "deepseek_web_tools_custom_tool_removed");
    }
    tools = filterDeepSeekResponsesConflictingClientTools(
      tools,
      removed,
      toolsResult.hasCustom,
    );
  }
  req.tools = tools;
  const choiceName = namedToolChoice(req.tool_choice);
  if (choiceName !== "") {
    const alias = deepSeekToolChoiceAliases(tools)[choiceName];
    if (alias !== undefined && alias !== "") {
      req.tool_choice = renameResponsesToolChoice(req.tool_choice, alias);
    }
    const resolvedName =
      alias !== undefined && alias !== "" ? alias : choiceName;
    if (removed.has(resolvedName)) {
      omit("tool_choice", "deepseek_web_tools_conflicting_tool_choice_removed");
      req.tool_choice = undefined;
    } else if (deepSeekResponsesWebToolTypes.has(resolvedName)) {
      omit("tool_choice", "deepseek_web_tool_choice_cannot_be_forced");
      req.tool_choice = undefined;
    }
  }

  if (Array.isArray(req.input)) {
    const sanitized = sanitizeDeepSeekResponsesInput(req.input);
    if (sanitized.changed) {
      omit("input", "deepseek_input_item_incompatible");
      req.input = sanitized.items;
    }
  }
  return diagnostics;
}

export function applyDeepSeekResponsesCapabilities(
  baseURL: string,
  report: {
    hostedTools?: Record<string, boolean>;
    hostedPolicies?: Record<string, boolean>;
    supportedEvents?: string[];
    supportedItems?: string[];
  },
): void {
  if (!isDeepSeekBaseURL(baseURL)) return;
  if (report.hostedTools === undefined) report.hostedTools = {};
  report.hostedTools["deepseek_web_search"] = true;
  report.hostedTools["deepseek_read_url"] = true;
  if (report.hostedPolicies !== undefined) {
    delete report.hostedPolicies["code_interpreter"];
  }
  if (report.supportedEvents !== undefined) {
    report.supportedEvents.push(
      "response.web_search_call.in_progress",
      "response.web_search_call.searching",
      "response.web_search_call.completed",
    );
  }
  if (report.supportedItems !== undefined) {
    report.supportedItems.push("tool_search_call", "tool_search_output");
  }
}

export type { ResponsesInputItem };
