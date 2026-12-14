// The /mcpmgr in-place MCP manager: one framed popup over the scoped mcp.json
// that adds, edits, deletes, enables, and disables servers one field at a time.
// It mirrors the mothx TUI's mcpmgr flow, including the nested request-header
// list editor (add/edit/delete headers like the provider headers view).
//
// Configuration remains owned by src/config/mcp.ts. Saving writes the scoped
// file and asks the session host to reconnect configured MCP servers in place
// when the Runtime offers that capability.

import {
  globalMCPPath,
  loadMCPConfig,
  type MCPServer,
  type MCPKeyValue,
  mcpServerEnabled,
  normalizeMCPConfig,
  saveMCPConfig,
} from "../config/mcp.ts";
import { projectPathFor } from "../config/paths.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { clampWidth, frame } from "./dialog.ts";
import { type KeyEvent } from "./keys.ts";
import type { Translator } from "./i18n.ts";
import { ACCENT, BOLD, DIM, RED, RESET } from "./theme.ts";

/** One transport choice offered when creating/editing a server. */
export const MCP_TRANSPORT_OPTIONS = [
  {
    type: "stdio",
    title: "Local stdio",
    description: "Start a local command and communicate over stdin/stdout",
  },
  {
    type: "http",
    title: "Streamable HTTP",
    description: "Connect to a current MCP remote endpoint",
  },
  {
    type: "sse",
    title: "Legacy SSE",
    description: "Connect using a legacy stream URL plus message URL",
  },
] as const;

/** The session surface the panel may use. */
export interface McpMgrPanelHost {
  readonly translator: Translator;
  readonly workDir: string;
  /**
   * Optional Runtime-owned reconnect after a config write. Absent means the
   * manager is configuration-only (for example before a Runtime exists).
   */
  reload?(
    scope: string,
  ): Promise<{ failures?: string[] } | void> | { failures?: string[] } | void;
  settle(message: string, error?: boolean): void;
  requestRender(): void;
}

type Scope = "project" | "global";

interface McpMgrState {
  scope: Scope;
  path: string;
  servers: MCPServer[];
  cursor: number;
  choosingType: boolean;
  typeCursor: number;
  editing: boolean;
  editingIndex: number;
  draft: MCPServer;
  formCursor: number;
  inputField: string;
  inputValue: string;
  confirmDelete: boolean;
  error: string;
  message: string;
  headersEditing: boolean;
  headersCursor: number;
  headerIndex: number;
  headerKey: string;
}

interface FormField {
  key: string;
  title: string;
  description: string;
}

function cloneServer(server: MCPServer): MCPServer {
  return {
    ...server,
    ...(server.args ? { args: [...server.args] } : {}),
    ...(server.headers
      ? { headers: server.headers.map((pair) => ({ ...pair })) }
      : {}),
    ...(server.env ? { env: server.env.map((pair) => ({ ...pair })) } : {}),
  };
}

function cloneKeyValues(pairs: MCPKeyValue[] | undefined): MCPKeyValue[] {
  return (pairs ?? []).map((pair) => ({ ...pair }));
}

/** Validates one draft server before persistence. */
export function validateMCPServer(
  server: MCPServer,
  existing: MCPServer[],
  editingIndex: number,
): string {
  const name = (server.name ?? "").trim();
  const type = (server.type ?? "").trim();
  if (name === "") return "MCP server name is required";
  for (let i = 0; i < existing.length; i += 1) {
    if (i !== editingIndex && (existing[i].name ?? "").trim() === name) {
      return `MCP server name ${JSON.stringify(name)} already exists`;
    }
  }
  switch (type) {
    case "stdio":
      if ((server.command ?? "").trim() === "") {
        return "stdio MCP server requires command";
      }
      break;
    case "http":
      if ((server.url ?? "").trim() === "") {
        return "http MCP server requires url";
      }
      break;
    case "sse":
      if (
        (server.url ?? "").trim() === "" ||
        (server.messageUrl ?? "").trim() === ""
      ) {
        return "legacy sse MCP server requires url and messageUrl";
      }
      break;
    default:
      return "MCP transport must be stdio, http, or sse";
  }
  return "";
}

function parsePairs(value: string): MCPKeyValue[] {
  const pairs: MCPKeyValue[] = [];
  for (const rawLine of value.split(/[\n,;]/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const index = line.indexOf("=");
    const name = index < 0 ? "" : line.slice(0, index).trim();
    if (index < 0 || name === "") {
      throw new Error("each entry must use NAME=value");
    }
    pairs.push({ name, value: line.slice(index + 1) });
  }
  return pairs;
}

function pairsValue(pairs: MCPKeyValue[] | undefined): string {
  return (pairs ?? []).map((pair) => `${pair.name}=${pair.value}`).join("\n");
}

function pairsSummary(pairs: MCPKeyValue[] | undefined): string {
  if (pairs === undefined || pairs.length === 0) return "none";
  return `${pairs.length} configured`;
}

function emptyMcpState(scope: Scope, path: string): McpMgrState {
  return {
    scope,
    path,
    servers: [],
    cursor: 0,
    choosingType: false,
    typeCursor: 0,
    editing: false,
    editingIndex: -1,
    draft: { name: "" },
    formCursor: 0,
    inputField: "",
    inputValue: "",
    confirmDelete: false,
    error: "",
    message: "",
    headersEditing: false,
    headersCursor: 0,
    headerIndex: -1,
    headerKey: "",
  };
}

/** Panel state machine. Owned by the session; keys route through handleKey. */
export class McpMgrPanel {
  #host: McpMgrPanelHost;
  #dialog: { close(): void };
  #state: McpMgrState;
  #closed = false;

  constructor(
    host: McpMgrPanelHost,
    dialog: { close(): void },
    initialScope: string = "project",
  ) {
    this.#host = host;
    this.#dialog = dialog;
    const scope: Scope = initialScope === "global" ? "global" : "project";
    this.#state = emptyMcpState(scope, this.#pathFor(scope));
    this.#loadScope(scope);
  }

  get closed(): boolean {
    return this.#closed;
  }

  get scope(): Scope {
    return this.#state.scope;
  }

  get servers(): MCPServer[] {
    return this.#state.servers;
  }

  get message(): string {
    return this.#state.message;
  }

  get error(): string {
    return this.#state.error;
  }

  close(message = "", error = false): void {
    if (this.#closed) return;
    this.#closed = true;
    if (message !== "") this.#host.settle(message, error);
    this.#dialog.close();
  }

  #pathFor(scope: Scope): string {
    return scope === "global"
      ? globalMCPPath()
      : projectPathFor(this.#host.workDir, "mcp.json");
  }

  #loadScope(scope: Scope): void {
    const path = this.#pathFor(scope);
    let servers: MCPServer[] = [];
    let error = "";
    try {
      const cfg = loadMCPConfig(path);
      normalizeMCPConfig(cfg);
      servers = (cfg.mcpServers ?? []).map(cloneServer);
    } catch (err) {
      if (!isMissingFile(err)) error = `Load MCP config: ${errorMessage(err)}`;
    }
    this.#state.scope = scope;
    this.#state.path = path;
    this.#state.servers = servers;
    if (this.#state.cursor >= servers.length) {
      this.#state.cursor = Math.max(0, servers.length - 1);
    }
    this.#state.error = error;
    this.#state.message = "";
    this.#host.requestRender();
  }

  #save(): boolean {
    const cfg = {
      mcpServers: this.#state.servers.map(cloneServer),
    };
    normalizeMCPConfig(cfg);
    try {
      saveMCPConfig(this.#state.path, cfg);
    } catch (err) {
      this.#state.error = `Save MCP config: ${errorMessage(err)}`;
      return false;
    }
    this.#state.servers = (cfg.mcpServers ?? []).map(cloneServer);
    if (this.#host.reload !== undefined) {
      this.#state.message = "Saved. Reconnecting MCP servers...";
      const reload = this.#host.reload;
      const applyOutcome = (outcome: { failures?: string[] } | void): void => {
        if (this.#closed) return;
        const failures = outcome?.failures ?? [];
        if (failures.length > 0) {
          this.#state.error = failures.join("; ");
        }
        this.#host.requestRender();
      };
      const applyError = (err: unknown): void => {
        if (this.#closed) return;
        this.#state.error = `Reload MCP servers: ${errorMessage(err)}`;
        this.#host.requestRender();
      };
      try {
        const outcome = reload(this.#state.scope);
        const promiseLike = outcome as PromiseLike<{
          failures?: string[];
        } | void> | null;
        if (
          promiseLike !== null &&
          typeof promiseLike === "object" &&
          typeof promiseLike.then === "function"
        ) {
          void promiseLike.then(applyOutcome, applyError);
        } else {
          applyOutcome(outcome as { failures?: string[] } | void);
        }
      } catch (err) {
        applyError(err);
      }
    } else {
      this.#state.message =
        "Saved. Run /reload to apply MCP changes to this session.";
    }
    return true;
  }

  // --- Form model -----------------------------------------------------------

  #formFields(): FormField[] {
    const draft = this.#state.draft;
    const fields: FormField[] = [
      {
        key: "name",
        title: "Name",
        description: valueOrDefault(draft.name, "required"),
      },
      { key: "type", title: "Transport", description: draft.type ?? "" },
    ];
    if ((draft.type ?? "stdio") === "stdio") {
      fields.push({
        key: "command",
        title: "Command",
        description: valueOrDefault(draft.command, "required"),
      });
    } else {
      fields.push({
        key: "url",
        title: "URL",
        description: valueOrDefault(draft.url, "required"),
      });
      if (draft.type === "sse") {
        fields.push({
          key: "messageUrl",
          title: "Message URL",
          description: valueOrDefault(
            draft.messageUrl,
            "required for legacy SSE",
          ),
        });
      }
    }
    fields.push(
      {
        key: "args",
        title: "Arguments",
        description: (draft.args ?? []).join(" "),
      },
      {
        key: "env",
        title: "Environment",
        description: pairsSummary(draft.env),
      },
      {
        key: "headers",
        title: "Headers",
        description: pairsSummary(draft.headers),
      },
      {
        key: "enabled",
        title: "Enabled",
        description: mcpServerEnabled(draft) ? "true" : "false",
      },
      {
        key: "save",
        title: "Save server",
        description: "Write this MCP server to mcp.json",
      },
      {
        key: "cancel",
        title: "Cancel",
        description: "Discard changes",
      },
    );
    return fields;
  }

  #headerOptions(): FormField[] {
    const headers = this.#state.draft.headers ?? [];
    const options: FormField[] = headers.map((header, index) => ({
      key: `edit:${index}`,
      title: header.name,
      description: valueOrDefault(header.value, "(empty)"),
    }));
    options.push(
      {
        key: "add",
        title: "+ Add Header",
        description: "Add a request header",
      },
      { key: "done", title: "Done", description: "Return to server settings" },
    );
    return options;
  }

  #beginTypeChoice(): void {
    this.#state.choosingType = true;
    this.#state.typeCursor = 0;
    this.#state.error = "";
    this.#state.confirmDelete = false;
  }

  #chooseType(): void {
    const option = MCP_TRANSPORT_OPTIONS[this.#state.typeCursor];
    if (option === undefined) return;
    this.#state.choosingType = false;
    if (this.#state.editing && this.#state.editingIndex >= 0) {
      this.#state.draft.type = option.type;
      this.#state.formCursor = 0;
      return;
    }
    this.#state.editing = true;
    this.#state.editingIndex = -1;
    this.#state.headersEditing = false;
    this.#state.headerIndex = -1;
    this.#state.draft = { name: "", type: option.type, enabled: true };
    this.#state.formCursor = 0;
    this.#state.error = "";
  }

  #beginEdit(index: number): void {
    if (index < 0 || index >= this.#state.servers.length) return;
    this.#state.editing = true;
    this.#state.editingIndex = index;
    this.#state.headersEditing = false;
    this.#state.headerIndex = -1;
    this.#state.headerKey = "";
    this.#state.draft = cloneServer(this.#state.servers[index]);
    this.#state.formCursor = 0;
    this.#state.inputField = "";
    this.#state.inputValue = "";
    this.#state.error = "";
  }

  #closeForm(): void {
    this.#state.choosingType = false;
    this.#state.editing = false;
    this.#state.editingIndex = -1;
    this.#state.draft = { name: "" };
    this.#state.formCursor = 0;
    this.#state.inputField = "";
    this.#state.inputValue = "";
    this.#state.error = "";
    this.#state.headersEditing = false;
    this.#state.headersCursor = 0;
    this.#state.headerIndex = -1;
    this.#state.headerKey = "";
  }

  #beginInput(field: string, value = ""): void {
    this.#state.inputField = field;
    this.#state.inputValue = value;
    this.#state.error = "";
  }

  #fieldValue(field: string): string {
    const draft = this.#state.draft;
    switch (field) {
      case "name":
        return draft.name ?? "";
      case "command":
        return draft.command ?? "";
      case "url":
        return draft.url ?? "";
      case "messageUrl":
        return draft.messageUrl ?? "";
      case "args":
        return (draft.args ?? []).join(" ");
      case "env":
        return pairsValue(draft.env);
      case "headerValue": {
        const headers = draft.headers ?? [];
        if (
          this.#state.headerIndex >= 0 &&
          this.#state.headerIndex < headers.length
        ) {
          return headers[this.#state.headerIndex].value;
        }
        const index = this.#headerIndex(this.#state.headerKey);
        return index >= 0 ? headers[index].value : "";
      }
      default:
        return "";
    }
  }

  #fieldPlaceholder(field: string): string {
    switch (field) {
      case "args":
        return "space-separated command arguments";
      case "env":
        return "NAME=value, one entry per line";
      case "headerKey":
        return "header name";
      case "headerValue":
        return "header value";
      default:
        return field;
    }
  }

  #inputPrompt(): string {
    if (this.#state.inputField === "headerKey") return "Header name:";
    if (this.#state.inputField === "headerValue") {
      return `Header value for ${this.#state.headerKey}:`;
    }
    return `Set ${this.#state.inputField}:`;
  }

  #headerIndex(name: string): number {
    return (this.#state.draft.headers ?? []).findIndex(
      (header) => header.name === name,
    );
  }

  #deleteSelectedHeader(): boolean {
    const options = this.#headerOptions();
    const selected = options[this.#state.headersCursor];
    if (selected === undefined || !selected.key.startsWith("edit:")) {
      return false;
    }
    const headers = cloneKeyValues(this.#state.draft.headers);
    headers.splice(this.#state.headersCursor, 1);
    this.#state.draft.headers = headers;
    this.#state.headersCursor = Math.max(0, headers.length - 1);
    return true;
  }

  #selectHeaderOption(key: string): void {
    if (key === "done") {
      this.#state.headersEditing = false;
      this.#state.headersCursor = 0;
      return;
    }
    if (key === "add") {
      this.#state.headerKey = "";
      this.#state.headerIndex = -1;
      this.#beginInput("headerKey", "");
      return;
    }
    if (key.startsWith("edit:")) {
      const headers = this.#state.draft.headers ?? [];
      const index = this.#state.headersCursor;
      if (index < 0 || index >= headers.length) return;
      this.#state.headerKey = headers[index].name;
      this.#state.headerIndex = index;
      this.#beginInput("headerValue", headers[index].value);
    }
  }

  #submitInput(): void {
    const field = this.#state.inputField;
    const raw = this.#state.inputValue;
    const value = raw.trim();
    const draft = this.#state.draft;
    switch (field) {
      case "name":
        draft.name = value;
        break;
      case "command":
        draft.command = value;
        break;
      case "url":
        draft.url = value;
        break;
      case "messageUrl":
        draft.messageUrl = value;
        break;
      case "args":
        if (value === "") delete draft.args;
        else draft.args = value.split(/\s+/).filter(Boolean);
        break;
      case "env":
        try {
          draft.env = parsePairs(raw);
        } catch (err) {
          this.#state.error = `Environment: ${errorMessage(err)}`;
          return;
        }
        break;
      case "headerKey": {
        if (value === "") {
          this.#state.error = "Header name is required";
          return;
        }
        this.#state.headerKey = value;
        this.#state.headerIndex = this.#headerIndex(value);
        const existing = this.#state.headerIndex;
        this.#beginInput(
          "headerValue",
          existing >= 0 ? ((draft.headers ?? [])[existing]?.value ?? "") : "",
        );
        return;
      }
      case "headerValue": {
        const headers = cloneKeyValues(draft.headers);
        let index = this.#state.headerIndex;
        if (index < 0 || index >= headers.length) {
          index = this.#headerIndex(this.#state.headerKey);
        }
        if (index >= 0 && index < headers.length) {
          headers[index].value = value;
        } else if (this.#state.headerKey !== "") {
          headers.push({ name: this.#state.headerKey, value });
        }
        draft.headers = headers;
        this.#state.headerIndex = -1;
        this.#state.headerKey = "";
        break;
      }
      default:
        break;
    }
    this.#state.inputField = "";
    this.#state.inputValue = "";
  }

  #saveDraft(): void {
    const draft = cloneServer(this.#state.draft);
    const error = validateMCPServer(
      draft,
      this.#state.servers,
      this.#state.editingIndex,
    );
    if (error !== "") {
      this.#state.error = error;
      return;
    }
    draft.name = (draft.name ?? "").trim();
    draft.type = (draft.type ?? "").trim();
    if (draft.command !== undefined) draft.command = draft.command.trim();
    if (draft.url !== undefined) draft.url = draft.url.trim();
    if (draft.messageUrl !== undefined) {
      draft.messageUrl = draft.messageUrl.trim();
    }
    if (this.#state.editingIndex < 0) {
      this.#state.servers = [...this.#state.servers, draft];
      this.#state.cursor = this.#state.servers.length - 1;
    } else {
      this.#state.servers = this.#state.servers.map((server, index) =>
        index === this.#state.editingIndex ? draft : server,
      );
    }
    if (!this.#save()) return;
    this.#closeForm();
    this.#host.requestRender();
  }

  // --- Key routing ----------------------------------------------------------

  handleKey(ev: KeyEvent): boolean {
    if (this.#closed) return false;
    if (this.#state.inputField !== "") {
      this.#handleInputKey(ev);
      return true;
    }
    if (this.#state.choosingType) {
      this.#handleTypeKey(ev);
      return true;
    }
    if (this.#state.headersEditing) {
      this.#handleHeadersKey(ev);
      return true;
    }
    if (this.#state.editing) {
      this.#handleFormKey(ev);
      return true;
    }
    if (this.#state.confirmDelete) {
      this.#handleConfirmDeleteKey(ev);
      return true;
    }
    this.#handleMainKey(ev);
    return true;
  }

  #handleInputKey(ev: KeyEvent): void {
    if (ev.type === "text") {
      this.#state.inputValue += ev.text;
      this.#host.requestRender();
      return;
    }
    if (ev.name === "backspace") {
      const chars = Array.from(this.#state.inputValue);
      chars.pop();
      this.#state.inputValue = chars.join("");
      this.#host.requestRender();
      return;
    }
    if (ev.name === "enter") {
      this.#submitInput();
      this.#host.requestRender();
      return;
    }
    if (ev.name === "escape") {
      this.#state.inputField = "";
      this.#state.inputValue = "";
      this.#host.requestRender();
    }
  }

  #handleTypeKey(ev: KeyEvent): void {
    if (ev.type === "text") {
      if (ev.text === "k") this.#moveType(-1);
      else if (ev.text === "j") this.#moveType(1);
      return;
    }
    switch (ev.name) {
      case "escape":
        this.#state.choosingType = false;
        this.#host.requestRender();
        return;
      case "up":
        this.#moveType(-1);
        return;
      case "down":
        this.#moveType(1);
        return;
      case "enter":
        this.#chooseType();
        this.#host.requestRender();
        return;
      default:
        return;
    }
  }

  #moveType(delta: number): void {
    const next = this.#state.typeCursor + delta;
    if (next < 0 || next >= MCP_TRANSPORT_OPTIONS.length) return;
    this.#state.typeCursor = next;
    this.#host.requestRender();
  }

  #handleHeadersKey(ev: KeyEvent): void {
    const options = this.#headerOptions();
    if (ev.type === "text") {
      if (ev.text === "k") this.#moveHeaderCursor(-1);
      else if (ev.text === "j") this.#moveHeaderCursor(1);
      else if (ev.text === "e") {
        const selected = options[this.#state.headersCursor];
        if (selected !== undefined) this.#selectHeaderOption(selected.key);
        this.#host.requestRender();
      }
      return;
    }
    switch (ev.name) {
      case "escape":
        this.#state.headersEditing = false;
        this.#state.headersCursor = 0;
        this.#host.requestRender();
        return;
      case "up":
        this.#moveHeaderCursor(-1);
        return;
      case "down":
        this.#moveHeaderCursor(1);
        return;
      case "backspace":
        if (this.#deleteSelectedHeader()) this.#state.error = "";
        this.#host.requestRender();
        return;
      case "enter": {
        const selected = options[this.#state.headersCursor];
        if (selected !== undefined) this.#selectHeaderOption(selected.key);
        this.#host.requestRender();
        return;
      }
      default:
        return;
    }
  }

  #moveHeaderCursor(delta: number): void {
    const count = this.#headerOptions().length;
    const next = this.#state.headersCursor + delta;
    if (next < 0 || next >= count) return;
    this.#state.headersCursor = next;
    this.#host.requestRender();
  }

  #handleFormKey(ev: KeyEvent): void {
    const fields = this.#formFields();
    if (ev.type === "text") {
      if (ev.text === "k") this.#moveFormCursor(-1);
      else if (ev.text === "j") this.#moveFormCursor(1);
      else if (ev.text === "e") {
        const field = fields[this.#state.formCursor];
        if (field !== undefined) this.#activateFormField(field.key);
        this.#host.requestRender();
      }
      return;
    }
    switch (ev.name) {
      case "escape":
        this.#closeForm();
        this.#host.requestRender();
        return;
      case "up":
        this.#moveFormCursor(-1);
        return;
      case "down":
        this.#moveFormCursor(1);
        return;
      case "enter": {
        const field = fields[this.#state.formCursor];
        if (field !== undefined) this.#activateFormField(field.key);
        this.#host.requestRender();
        return;
      }
      default:
        return;
    }
  }

  #moveFormCursor(delta: number): void {
    const count = this.#formFields().length;
    const next = this.#state.formCursor + delta;
    if (next < 0 || next >= count) return;
    this.#state.formCursor = next;
    this.#host.requestRender();
  }

  #activateFormField(key: string): void {
    switch (key) {
      case "type": {
        this.#state.choosingType = true;
        const current = this.#state.draft.type ?? "stdio";
        const index = MCP_TRANSPORT_OPTIONS.findIndex(
          (option) => option.type === current,
        );
        this.#state.typeCursor = index >= 0 ? index : 0;
        return;
      }
      case "headers":
        this.#state.headersEditing = true;
        this.#state.headersCursor = 0;
        this.#state.error = "";
        return;
      case "enabled":
        this.#state.draft.enabled = !mcpServerEnabled(this.#state.draft);
        return;
      case "save":
        this.#saveDraft();
        return;
      case "cancel":
        this.#closeForm();
        return;
      default:
        this.#beginInput(key, this.#fieldValue(key));
    }
  }

  #handleConfirmDeleteKey(ev: KeyEvent): void {
    if (ev.type === "text") {
      const lower = ev.text.toLowerCase();
      if (lower === "n") {
        this.#state.confirmDelete = false;
        this.#host.requestRender();
      } else if (lower === "y") {
        if (this.#state.cursor < this.#state.servers.length) {
          this.#state.servers = this.#state.servers.filter(
            (_, index) => index !== this.#state.cursor,
          );
          if (this.#state.cursor >= this.#state.servers.length) {
            this.#state.cursor = Math.max(0, this.#state.servers.length - 1);
          }
          this.#save();
        }
        this.#state.confirmDelete = false;
        this.#host.requestRender();
      }
      return;
    }
    if (ev.name === "escape") {
      this.#state.confirmDelete = false;
      this.#host.requestRender();
    }
  }

  #handleMainKey(ev: KeyEvent): void {
    if (ev.type === "text") {
      const lower = ev.text.toLowerCase();
      switch (lower) {
        case "q":
          this.close();
          return;
        case "k":
          this.#moveCursor(-1);
          return;
        case "j":
          this.#moveCursor(1);
          return;
        case " ":
          this.#toggleCurrent();
          return;
        case "e":
          this.#beginEdit(this.#state.cursor);
          this.#host.requestRender();
          return;
        case "a":
          this.#beginTypeChoice();
          this.#host.requestRender();
          return;
        case "d":
          if (this.#state.cursor < this.#state.servers.length) {
            this.#state.confirmDelete = true;
            this.#host.requestRender();
          }
          return;
        case "r":
          this.#loadScope(this.#state.scope);
          return;
        case "g":
          this.#loadScope("global");
          return;
        case "p":
          this.#loadScope("project");
          return;
        default:
          return;
      }
    }
    switch (ev.name) {
      case "escape":
        this.close();
        return;
      case "up":
        this.#moveCursor(-1);
        return;
      case "down":
        this.#moveCursor(1);
        return;
      case "space":
        this.#toggleCurrent();
        return;
      case "enter":
        this.#beginEdit(this.#state.cursor);
        this.#host.requestRender();
        return;
      default:
        return;
    }
  }

  #moveCursor(delta: number): void {
    const next = this.#state.cursor + delta;
    if (next < 0 || next >= this.#state.servers.length) return;
    this.#state.cursor = next;
    this.#host.requestRender();
  }

  #toggleCurrent(): void {
    const server = this.#state.servers[this.#state.cursor];
    if (server === undefined) return;
    server.enabled = !mcpServerEnabled(server);
    this.#save();
    this.#host.requestRender();
  }

  // --- Render ---------------------------------------------------------------

  view(terminalWidth: number): string {
    const width = clampWidth(terminalWidth);
    const contentWidth = Math.max(width - 6, 20);
    const lines: string[] = [`${BOLD}MCP Manager${RESET}`];
    lines.push(`${DIM}${"─".repeat(Math.min(contentWidth, 40))}${RESET}`);
    if (this.#state.inputField !== "") {
      lines.push(
        `${this.#inputPrompt()} ${this.#state.inputValue}`,
        `${DIM}${this.#fieldPlaceholder(this.#state.inputField)}${RESET}`,
        `${DIM}Enter: confirm  Esc: back${RESET}`,
      );
    } else if (this.#state.headersEditing) {
      lines.push("Configure headers:");
      for (let i = 0; i < this.#headerOptions().length; i += 1) {
        const field = this.#headerOptions()[i];
        const cursor = i === this.#state.headersCursor ? ">" : " ";
        const style = i === this.#state.headersCursor ? ACCENT + BOLD : "";
        const reset = style !== "" ? RESET : "";
        lines.push(
          truncate(
            `${style}${cursor} ${field.title.padEnd(24, " ")} ${field.description}${reset}`,
            contentWidth,
          ),
        );
      }
      lines.push(
        `${DIM}Up/Down: choose  Enter: edit/add  Backspace: delete  Esc: back${RESET}`,
      );
    } else if (this.#state.choosingType) {
      lines.push("Choose a transport:");
      for (let i = 0; i < MCP_TRANSPORT_OPTIONS.length; i += 1) {
        const option = MCP_TRANSPORT_OPTIONS[i];
        const cursor = i === this.#state.typeCursor ? ">" : " ";
        lines.push(
          truncate(
            `${cursor} ${option.title} - ${option.description}`,
            contentWidth,
          ),
        );
      }
      lines.push(`${DIM}Up/Down: choose  Enter: next  Esc: cancel${RESET}`);
    } else if (this.#state.editing) {
      lines.push("Configure MCP server:");
      const fields = this.#formFields();
      for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i];
        const cursor = i === this.#state.formCursor ? ">" : " ";
        const style = i === this.#state.formCursor ? ACCENT + BOLD : "";
        const reset = style !== "" ? RESET : "";
        lines.push(
          truncate(
            `${style}${cursor} ${field.title.padEnd(14, " ")} ${field.description}${reset}`,
            contentWidth,
          ),
        );
      }
      lines.push(
        `${DIM}Up/Down: choose  Enter: set/toggle  Esc: cancel${RESET}`,
      );
    } else if (this.#state.confirmDelete) {
      const server = this.#state.servers[this.#state.cursor];
      lines.push(`Delete ${JSON.stringify(server?.name ?? "")}? y/n`);
    } else {
      lines.push(
        `${DIM}g/p: global/project  a:add  enter/e:edit  space:enable  d:delete  r:reload  esc:close${RESET}`,
        `${DIM}Scope: ${this.#state.scope}  Path: ${this.#state.path}${RESET}`,
      );
      if (this.#state.servers.length === 0) {
        lines.push("(no MCP servers; press a to add one)");
      }
      for (let i = 0; i < this.#state.servers.length; i += 1) {
        const server = this.#state.servers[i];
        const cursor = i === this.#state.cursor ? ">" : " ";
        const style = i === this.#state.cursor ? ACCENT + BOLD : "";
        const reset = style !== "" ? RESET : "";
        const state = mcpServerEnabled(server) ? "on" : "off";
        const target = (server.command ?? "") || (server.url ?? "") || "-";
        lines.push(
          truncate(
            `${style}${cursor} [${state}] ${(server.name ?? "").padEnd(18, " ")} ${(server.type ?? "stdio").padEnd(5, " ")} ${target}${reset}`,
            contentWidth,
          ),
        );
      }
    }
    if (this.#state.message !== "") {
      lines.push("", `${this.#state.message}`);
    }
    if (this.#state.error !== "") {
      lines.push("", `${RED}${this.#state.error}${RESET}`);
    }
    return frame(lines, width);
  }
}

function valueOrDefault(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? fallback : trimmed;
}

function truncate(value: string, width: number): string {
  const plain = stripAnsi(value);
  const chars = Array.from(plain);
  if (chars.length <= width) return value;
  if (width <= 1) return "…";
  return chars.slice(0, width - 1).join("") + "…";
}

function stripAnsi(value: string): string {
  // ANSI SGR only (colors/bold) emitted above; avoid altering literal text.
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingFile(err: unknown): boolean {
  if (err instanceof nodeRuntime.errors.NotFound) return true;
  const code = (err as { code?: unknown; cause?: { code?: unknown } } | null)
    ?.code;
  const causeCode = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "ENOENT" || causeCode === "ENOENT";
}
