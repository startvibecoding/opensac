// Built-in WebUI plugin: MCP server configuration editor.
//
// Mirrors the MothX WebUI MCP settings tab over `manage.mcp.list` /
// `manage.mcp.set`. Existing configured header/env values are never projected
// by the Core, so their names are shown read-only and replacing them requires
// explicitly entering the complete replacement set.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconContextInjectionOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginField,
  PluginPage,
  PluginSection,
  useCoreData,
  useHostState,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface McpPairView {
  name: string;
  valueConfigured?: boolean;
}

interface McpServerView {
  name: string;
  type?: string;
  enabled?: boolean;
  command?: string;
  args?: string[];
  url?: string;
  messageUrl?: string;
  env?: McpPairView[];
  headers?: McpPairView[];
}

interface McpConfigView {
  scope: string;
  sessionId?: string;
  path?: string;
  servers: McpServerView[];
}

interface ServerDraft {
  name: string;
  type: string;
  enabled: boolean;
  command: string;
  argsText: string;
  url: string;
  messageUrl: string;
  headersText: string;
  envText: string;
  existingHeaders: McpPairView[];
  existingEnv: McpPairView[];
  isNew: boolean;
  editSecrets: boolean;
}

const EMPTY_CONFIG: McpConfigView = { scope: "global", servers: [] };

export const MCP_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-mcp",
  name: "MCP",
  description:
    "Manage global or project MCP server entries through the Core MCP configuration document.",
  settingsSections: [
    {
      id: "mcp",
      label: "MCP",
      order: 30,
      icon: IconContextInjectionOutlineMedium,
      component: McpSettings,
    },
  ],
};

function McpSettings({ core }: WebuiPluginComponentProps): ReactNode {
  const host = useHostState(core);
  const [scope, setScope] = useState<"global" | "project">("global");
  const projectReady = host.activeSessionId !== "";
  const scopeSessionId = scope === "project" ? host.activeSessionId : "";
  const query = useCoreData<McpConfigView>(
    core,
    `mcp:${scope}:${scopeSessionId}`,
    async () => {
      if (scope === "project" && scopeSessionId === "") return EMPTY_CONFIG;
      const view = await core.call<McpConfigView>("manage.mcp.list", {
        scope,
        ...(scope === "project" ? { sessionId: scopeSessionId } : {}),
      });
      return {
        scope: view?.scope ?? scope,
        ...(view?.sessionId === undefined ? {} : { sessionId: view.sessionId }),
        ...(view?.path === undefined ? {} : { path: view.path }),
        servers: Array.isArray(view?.servers) ? view.servers : [],
      };
    },
    EMPTY_CONFIG,
  );
  const [drafts, setDrafts] = useState<ServerDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setDrafts(query.data.servers.map(toDraft));
    setDirty(false);
  }, [query.data]);

  const updateDraft = (index: number, patch: Partial<ServerDraft>): void => {
    setDrafts((current) =>
      current.map((draft, at) =>
        at === index ? { ...draft, ...patch } : draft,
      ),
    );
    setDirty(true);
    setNotice("");
  };

  const addServer = (): void => {
    setDrafts((current) => [...current, emptyDraft()]);
    setDirty(true);
    setNotice("");
  };

  const removeServer = (index: number): void => {
    setDrafts((current) => current.filter((_, at) => at !== index));
    setDirty(true);
    setNotice("");
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    const names = drafts.map((draft) => draft.name.trim());
    if (names.some((name) => name === "")) {
      setActionError("Each MCP server requires a non-empty name.");
      return;
    }
    if (new Set(names).size !== names.length) {
      setActionError("MCP server names must be unique.");
      return;
    }
    setSaving(true);
    setActionError("");
    setNotice("");
    try {
      const servers = drafts.map((draft) => {
        const entry: Record<string, unknown> = {
          name: draft.name.trim(),
          type: draft.type,
          enabled: draft.enabled,
          command: draft.type === "stdio" ? draft.command.trim() : "",
          args: draft.type === "stdio" ? splitLines(draft.argsText) : [],
          url: draft.type === "stdio" ? "" : draft.url.trim(),
          messageUrl: draft.type === "sse" ? draft.messageUrl.trim() : "",
        };
        if (draft.isNew || draft.editSecrets) {
          entry.headers = parsePairs(draft.headersText, "header");
          entry.env = parsePairs(draft.envText, "env");
        }
        return entry;
      });
      const result = await core.call<McpConfigView>("manage.mcp.set", {
        scope,
        ...(scope === "project" ? { sessionId: scopeSessionId } : {}),
        servers,
      });
      setDrafts((result?.servers ?? []).map(toDraft));
      setDirty(false);
      setNotice("MCP configuration saved.");
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  if (scope === "project" && !projectReady) {
    return (
      <PluginPage
        title="MCP servers"
        subtitle="Global and per-project Model Context Protocol configuration."
        actions={
          <ScopeSelect
            scope={scope}
            onChange={(next) => {
              setScope(next);
              setActionError("");
              setNotice("");
            }}
          />
        }
      >
        <PluginSection>
          <PluginEmpty>
            Select a persisted session to edit its project `mcp.json`, or switch
            to global scope.
          </PluginEmpty>
        </PluginSection>
      </PluginPage>
    );
  }

  return (
    <PluginPage
      title="MCP servers"
      subtitle={
        query.data.path !== undefined && query.data.path !== ""
          ? `Configuration file: ${query.data.path}`
          : "Global and per-project Model Context Protocol configuration."
      }
      actions={
        <>
          <ScopeSelect
            scope={scope}
            onChange={(next) => {
              setScope(next);
              setActionError("");
              setNotice("");
            }}
          />
          <PluginButton
            variant="primary"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection
        title={`Servers (${drafts.length})`}
        actions={
          <>
            <PluginButton onClick={addServer}>Add server</PluginButton>
            <PluginButton disabled={query.loading} onClick={query.reload}>
              {query.loading ? "Refreshing…" : "Reload"}
            </PluginButton>
          </>
        }
      >
        {query.loading && drafts.length === 0 && (
          <PluginEmpty>Loading MCP servers…</PluginEmpty>
        )}
        {!query.loading && drafts.length === 0 && (
          <PluginEmpty>No MCP servers configured in this scope.</PluginEmpty>
        )}
        <div className="plugin-list">
          {drafts.map((draft, index) => (
            <article
              className="plugin-card"
              key={`${draft.isNew ? "new" : "existing"}:${index}`}
            >
              <div className="plugin-card-head">
                <div className="plugin-card-copy">
                  <h3 className="plugin-card-title">
                    {draft.name || `Server ${index + 1}`}
                  </h3>
                  <div className="plugin-card-meta">
                    <PluginBadge>{draft.type}</PluginBadge>
                    <PluginBadge tone={draft.enabled ? "success" : "neutral"}>
                      {draft.enabled ? "enabled" : "disabled"}
                    </PluginBadge>
                    {draft.isNew && <PluginBadge tone="info">new</PluginBadge>}
                  </div>
                </div>
                <div className="plugin-card-actions">
                  <PluginButton
                    variant="ghost"
                    onClick={() =>
                      updateDraft(index, { enabled: !draft.enabled })
                    }
                  >
                    {draft.enabled ? "Disable" : "Enable"}
                  </PluginButton>
                  <PluginButton
                    variant="danger"
                    onClick={() => removeServer(index)}
                  >
                    Remove
                  </PluginButton>
                </div>
              </div>
              <div className="plugin-form-grid">
                <PluginField label="Name">
                  <input
                    className="plugin-input"
                    value={draft.name}
                    placeholder="filesystem"
                    onChange={(event) =>
                      updateDraft(index, { name: event.currentTarget.value })
                    }
                  />
                </PluginField>
                <PluginField label="Transport">
                  <select
                    className="plugin-select"
                    value={draft.type}
                    onChange={(event) =>
                      updateDraft(index, { type: event.currentTarget.value })
                    }
                  >
                    <option value="stdio">stdio</option>
                    <option value="http">HTTP</option>
                    <option value="sse">SSE</option>
                  </select>
                </PluginField>
                {draft.type === "stdio" ? (
                  <>
                    <PluginField label="Command" wide>
                      <input
                        className="plugin-input plugin-mono"
                        value={draft.command}
                        placeholder="/absolute/path/to/mcp-server"
                        onChange={(event) =>
                          updateDraft(index, {
                            command: event.currentTarget.value,
                          })
                        }
                      />
                    </PluginField>
                    <PluginField
                      label="Arguments"
                      hint="One argument per line."
                      wide
                    >
                      <textarea
                        className="plugin-textarea plugin-mono"
                        rows={2}
                        value={draft.argsText}
                        placeholder="--port&#10;8080"
                        onChange={(event) =>
                          updateDraft(index, {
                            argsText: event.currentTarget.value,
                          })
                        }
                      />
                    </PluginField>
                  </>
                ) : (
                  <>
                    <PluginField label="URL" wide>
                      <input
                        className="plugin-input plugin-mono"
                        value={draft.url}
                        placeholder="https://mcp.example.com"
                        onChange={(event) =>
                          updateDraft(index, {
                            url: event.currentTarget.value,
                          })
                        }
                      />
                    </PluginField>
                    {draft.type === "sse" && (
                      <PluginField label="Message URL" wide>
                        <input
                          className="plugin-input plugin-mono"
                          value={draft.messageUrl}
                          placeholder="https://mcp.example.com/messages"
                          onChange={(event) =>
                            updateDraft(index, {
                              messageUrl: event.currentTarget.value,
                            })
                          }
                        />
                      </PluginField>
                    )}
                  </>
                )}
              </div>
              <SecretSection
                draft={draft}
                onEditSecrets={(next) =>
                  updateDraft(index, { editSecrets: next })
                }
                onChange={(field, value) =>
                  updateDraft(index, { [field]: value })
                }
              />
            </article>
          ))}
        </div>
      </PluginSection>
    </PluginPage>
  );
}

function ScopeSelect(props: {
  scope: "global" | "project";
  onChange: (scope: "global" | "project") => void;
}): ReactNode {
  return (
    <select
      className="plugin-select plugin-select-compact"
      value={props.scope}
      aria-label="MCP scope"
      onChange={(event) =>
        props.onChange(
          event.currentTarget.value === "project" ? "project" : "global",
        )
      }
    >
      <option value="global">global</option>
      <option value="project">project</option>
    </select>
  );
}

function SecretSection(props: {
  draft: ServerDraft;
  onEditSecrets: (edit: boolean) => void;
  onChange: (field: "headersText" | "envText", value: string) => void;
}): ReactNode {
  const { draft } = props;
  const editable = draft.isNew || draft.editSecrets;
  const hasExisting =
    draft.existingHeaders.length > 0 || draft.existingEnv.length > 0;
  if (!editable && !hasExisting) return null;
  return (
    <div className="plugin-detail-stack">
      {!editable && (
        <>
          <div className="plugin-card-meta">
            {draft.existingHeaders.length > 0 && (
              <>
                <span>Headers:</span>
                {draft.existingHeaders.map((pair) => (
                  <PluginBadge key={`h:${pair.name}`}>{pair.name}</PluginBadge>
                ))}
              </>
            )}
            {draft.existingEnv.length > 0 && (
              <>
                <span>Env:</span>
                {draft.existingEnv.map((pair) => (
                  <PluginBadge key={`e:${pair.name}`}>{pair.name}</PluginBadge>
                ))}
              </>
            )}
          </div>
          <div>
            <PluginButton
              variant="ghost"
              onClick={() => props.onEditSecrets(true)}
            >
              Replace headers/env
            </PluginButton>
          </div>
        </>
      )}
      {editable && (
        <>
          {draft.editSecrets && !draft.isNew && (
            <p className="plugin-muted">
              Entering this section replaces the complete configured set; the
              Core never returns existing secret values.
            </p>
          )}
          <div className="plugin-form-grid">
            <PluginField label="Headers" hint="One NAME=value pair per line.">
              <textarea
                className="plugin-textarea plugin-mono"
                rows={2}
                value={draft.headersText}
                placeholder="Authorization=Bearer token"
                onChange={(event) =>
                  props.onChange("headersText", event.currentTarget.value)
                }
              />
            </PluginField>
            <PluginField label="Env" hint="One NAME=value pair per line.">
              <textarea
                className="plugin-textarea plugin-mono"
                rows={2}
                value={draft.envText}
                placeholder="API_KEY=secret"
                onChange={(event) =>
                  props.onChange("envText", event.currentTarget.value)
                }
              />
            </PluginField>
          </div>
          {draft.editSecrets && !draft.isNew && (
            <div>
              <PluginButton
                variant="ghost"
                onClick={() => props.onEditSecrets(false)}
              >
                Cancel secret replacement
              </PluginButton>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function emptyDraft(): ServerDraft {
  return {
    name: "",
    type: "stdio",
    enabled: true,
    command: "",
    argsText: "",
    url: "",
    messageUrl: "",
    headersText: "",
    envText: "",
    existingHeaders: [],
    existingEnv: [],
    isNew: true,
    editSecrets: true,
  };
}

function toDraft(server: McpServerView): ServerDraft {
  return {
    name: server.name ?? "",
    type: server.type || "stdio",
    enabled: server.enabled !== false,
    command: server.command ?? "",
    argsText: Array.isArray(server.args) ? server.args.join("\n") : "",
    url: server.url ?? "",
    messageUrl: server.messageUrl ?? "",
    headersText: "",
    envText: "",
    existingHeaders: Array.isArray(server.headers) ? server.headers : [],
    existingEnv: Array.isArray(server.env) ? server.env : [],
    isNew: false,
    editSecrets: false,
  };
}

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function parsePairs(
  text: string,
  label: string,
): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) {
      throw new Error(
        `invalid ${label} pair ${JSON.stringify(trimmed)}; use NAME=value`,
      );
    }
    const name = trimmed.slice(0, index).trim();
    if (name === "") {
      throw new Error(
        `invalid ${label} pair ${JSON.stringify(trimmed)}; use NAME=value`,
      );
    }
    out.push({ name, value: trimmed.slice(index + 1) });
  }
  return out;
}
