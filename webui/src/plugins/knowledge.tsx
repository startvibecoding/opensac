// Built-in WebUI plugin: managed knowledge bases.
//
// Ported from the MothX WebUI knowledge view over the Core's existing
// `manage.knowledge-bases.*` management methods. The Core owns snapshot
// storage, indexing runs, and evidence queries; the panel only projects them.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconDatabaseOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  formatNumber,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginField,
  PluginPage,
  PluginSection,
  shortId,
  useCoreData,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface KnowledgeBase {
  id: string;
  name: string;
  rootDir: string;
  preprocessProfile: string;
  provider: string;
  model: string;
  mode: string;
  thinkingLevel?: string;
  schedule: string;
  enabled: boolean;
}

interface KnowledgeSnapshot {
  id: string;
  status: string;
  fileCount: number;
  chunkCount: number;
  nodeCount: number;
  edgeCount: number;
  errorSummary?: string;
  finishedAt?: string;
}

interface KnowledgeBaseView {
  knowledgeBase: KnowledgeBase;
  snapshot: KnowledgeSnapshot | null;
  status: string;
}

interface QueryChunk {
  id: string;
  relativePath?: string;
  text: string;
  startLine: number;
  endLine: number;
}

interface QueryResult {
  knowledgeBase: KnowledgeBase;
  snapshot: KnowledgeSnapshot;
  chunks: QueryChunk[];
  nodes: Array<{ id: string; kind: string; label: string; summary?: string }>;
}

interface Draft {
  id: string;
  name: string;
  rootDir: string;
  preprocessProfile: string;
  provider: string;
  model: string;
  mode: string;
  thinkingLevel: string;
  schedule: string;
  enabled: boolean;
}

const EMPTY_DRAFT: Draft = {
  id: "",
  name: "",
  rootDir: "",
  preprocessProfile: "documents",
  provider: "",
  model: "",
  mode: "yolo",
  thinkingLevel: "",
  schedule: "manual",
  enabled: true,
};

const EMPTY_LIST: KnowledgeBaseView[] = [];

export const KNOWLEDGE_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-knowledge",
  name: "Knowledge",
  description:
    "Create, index, query, and remove managed knowledge bases and apply their MCP server.",
  panels: [
    {
      id: "knowledge",
      label: "Knowledge",
      order: 60,
      icon: IconDatabaseOutlineMedium,
      component: KnowledgePanel,
    },
  ],
};

function KnowledgePanel({ core }: WebuiPluginComponentProps): ReactNode {
  const query = useCoreData<KnowledgeBaseView[]>(
    core,
    "knowledge-bases",
    async () => {
      const result = await core.call<{ knowledgeBases: KnowledgeBaseView[] }>(
        "manage.knowledge-bases.list",
        {},
      );
      return Array.isArray(result?.knowledgeBases)
        ? result.knowledgeBases
        : EMPTY_LIST;
    },
    EMPTY_LIST,
  );
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [queryText, setQueryText] = useState("");
  const [queryResult, setQueryResult] = useState<QueryResult | null>(null);
  const [queryError, setQueryError] = useState("");

  const views = query.data;
  const selectedView =
    selectedId === ""
      ? undefined
      : views.find((view) => view.knowledgeBase.id === selectedId);

  useEffect(() => {
    if (selectedId === "") {
      setDraft(null);
      return;
    }
    if (selectedId === "__new__") {
      setDraft({ ...EMPTY_DRAFT });
      return;
    }
    if (selectedView === undefined) return;
    const base = selectedView.knowledgeBase;
    setDraft({
      id: base.id,
      name: base.name,
      rootDir: base.rootDir,
      preprocessProfile: base.preprocessProfile || "documents",
      provider: base.provider ?? "",
      model: base.model ?? "",
      mode: base.mode || "yolo",
      thinkingLevel: base.thinkingLevel ?? "",
      schedule: base.schedule || "manual",
      enabled: base.enabled !== false,
    });
  }, [selectedId, selectedView]);

  const updateDraft = (patch: Partial<Draft>): void => {
    setDraft((current) => (current === null ? null : { ...current, ...patch }));
  };

  const run = async (
    key: string,
    action: () => Promise<unknown>,
    done: string,
  ): Promise<void> => {
    if (busy !== "") return;
    setBusy(key);
    setActionError("");
    setNotice("");
    try {
      await action();
      setNotice(done);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  const save = async (): Promise<void> => {
    if (draft === null || busy !== "") return;
    if (draft.name.trim() === "" || draft.rootDir.trim() === "") {
      setActionError("Name and root directory are required.");
      return;
    }
    const payload = {
      name: draft.name.trim(),
      rootDir: draft.rootDir.trim(),
      preprocessProfile: draft.preprocessProfile,
      provider: draft.provider.trim(),
      model: draft.model.trim(),
      mode: draft.mode,
      thinkingLevel: draft.thinkingLevel,
      schedule: draft.schedule.trim() || "manual",
      enabled: draft.enabled,
    };
    setBusy("save");
    setActionError("");
    setNotice("");
    try {
      const result =
        draft.id === ""
          ? await core.call<KnowledgeBaseView>(
              "manage.knowledge-bases.create",
              { knowledgeBase: payload },
            )
          : await core.call<KnowledgeBaseView>(
              "manage.knowledge-bases.update",
              { id: draft.id, knowledgeBase: payload },
            );
      const nextId = result?.knowledgeBase?.id ?? draft.id;
      setNotice(
        draft.id === ""
          ? `Created knowledge base ${payload.name}.`
          : `Updated knowledge base ${payload.name}.`,
      );
      setSelectedId(nextId);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  const pickFolder = async (): Promise<void> => {
    if (draft === null || busy !== "") return;
    setActionError("");
    try {
      const result = await core.call<{ path: string | null }>(
        "manage.workspace.pick",
        {},
      );
      if (typeof result?.path === "string" && result.path !== "") {
        updateDraft({ rootDir: result.path });
      }
    } catch (caught) {
      setActionError(
        `Native directory picker failed: ${errorMessage(caught)}. Enter an absolute path manually.`,
      );
    }
  };

  const scanSelected = (): void => {
    if (selectedId === "" || selectedId === "__new__") return;
    void run(
      "scan",
      () => core.call("manage.knowledge-bases.scan", { id: selectedId }),
      "Index scan started. Refresh to see the completed snapshot.",
    );
  };

  const removeSelected = (): void => {
    if (selectedId === "" || selectedId === "__new__") return;
    const base = selectedView?.knowledgeBase;
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Delete knowledge base "${base?.name ?? selectedId}"? The source directory is never deleted.`,
      )
    ) {
      return;
    }
    void run(
      "delete",
      () => core.call("manage.knowledge-bases.delete", { id: selectedId }),
      "Knowledge base deleted.",
    ).then(() => {
      setSelectedId("");
      setQueryResult(null);
    });
  };

  const applyMcp = (): void => {
    if (selectedId === "" || selectedId === "__new__") return;
    void run(
      "mcp",
      () =>
        core.call("manage.knowledge-bases.mcp.apply", {
          id: selectedId,
          enabled: true,
        }),
      "Knowledge MCP server written to global MCP configuration.",
    );
  };

  const runQuery = async (): Promise<void> => {
    if (
      selectedId === "" ||
      selectedId === "__new__" ||
      queryText.trim() === ""
    ) {
      return;
    }
    setBusy("query");
    setQueryError("");
    setQueryResult(null);
    try {
      const result = await core.call<{ query: QueryResult }>(
        "manage.knowledge-bases.query",
        { id: selectedId, query: queryText.trim(), limit: 8 },
      );
      setQueryResult(result?.query ?? null);
    } catch (caught) {
      setQueryError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  return (
    <PluginPage
      title="Knowledge bases"
      subtitle="Directory indexes owned by the Runtime; source directories stay read-only."
      actions={
        <>
          <PluginButton
            variant="primary"
            disabled={busy !== ""}
            onClick={() => {
              setSelectedId("__new__");
              setQueryResult(null);
              setQueryError("");
            }}
          >
            New base
          </PluginButton>
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <div className="plugin-split">
        <PluginSection title={`Bases (${views.length})`}>
          {query.loading && views.length === 0 && (
            <PluginEmpty>Loading knowledge bases…</PluginEmpty>
          )}
          {!query.loading && views.length === 0 && (
            <PluginEmpty>
              No knowledge bases yet. Create one to index a directory.
            </PluginEmpty>
          )}
          <div className="plugin-list">
            {views.map((view) => {
              const base = view.knowledgeBase;
              const active = base.id === selectedId;
              return (
                <button
                  key={base.id}
                  type="button"
                  className="plugin-select-row"
                  data-active={active ? "true" : undefined}
                  onClick={() => {
                    setSelectedId(base.id);
                    setQueryResult(null);
                    setQueryError("");
                  }}
                >
                  <span className="plugin-select-row-copy">
                    <strong>{base.name}</strong>
                    <small className="plugin-code">{base.rootDir}</small>
                    <small>
                      {statusLabel(view)} · {base.schedule || "manual"}
                    </small>
                  </span>
                  <span className="plugin-row-badges">
                    {base.enabled === false && (
                      <PluginBadge>disabled</PluginBadge>
                    )}
                    <PluginBadge tone={snapshotTone(view)}>
                      {view.snapshot?.status ?? view.status ?? "unindexed"}
                    </PluginBadge>
                  </span>
                </button>
              );
            })}
          </div>
        </PluginSection>

        <PluginSection
          title={
            draft === null
              ? "Details"
              : draft.id === ""
                ? "New knowledge base"
                : `Edit ${draft.name || shortId(draft.id)}`
          }
          actions={
            draft !== null && draft.id !== "" ? (
              <>
                <PluginButton disabled={busy !== ""} onClick={scanSelected}>
                  {busy === "scan" ? "Starting…" : "Scan"}
                </PluginButton>
                <PluginButton disabled={busy !== ""} onClick={applyMcp}>
                  Apply MCP
                </PluginButton>
                <PluginButton
                  variant="danger"
                  disabled={busy !== ""}
                  onClick={removeSelected}
                >
                  Delete
                </PluginButton>
              </>
            ) : undefined
          }
        >
          {draft === null && (
            <PluginEmpty>
              Select a knowledge base on the left or create a new one.
            </PluginEmpty>
          )}
          {draft !== null && (
            <>
              {selectedView?.snapshot !== null &&
                selectedView?.snapshot !== undefined && (
                  <div className="plugin-meta-grid">
                    <span>Snapshot: {selectedView.snapshot.status}</span>
                    <span>
                      Files: {formatNumber(selectedView.snapshot.fileCount)}
                    </span>
                    <span>
                      Chunks: {formatNumber(selectedView.snapshot.chunkCount)}
                    </span>
                    <span>
                      Nodes: {formatNumber(selectedView.snapshot.nodeCount)}
                    </span>
                    <span>
                      Edges: {formatNumber(selectedView.snapshot.edgeCount)}
                    </span>
                    {selectedView.snapshot.errorSummary !== undefined &&
                      selectedView.snapshot.errorSummary !== "" && (
                        <span className="plugin-span-all plugin-danger">
                          {selectedView.snapshot.errorSummary}
                        </span>
                      )}
                  </div>
                )}
              <div className="plugin-form-grid">
                <PluginField label="Name">
                  <input
                    className="plugin-input"
                    value={draft.name}
                    placeholder="Project docs"
                    onChange={(event) =>
                      updateDraft({ name: event.currentTarget.value })
                    }
                  />
                </PluginField>
                <PluginField label="Root directory" wide>
                  <div className="plugin-inline-form">
                    <input
                      className="plugin-input plugin-mono"
                      value={draft.rootDir}
                      placeholder="/absolute/path/to/directory"
                      onChange={(event) =>
                        updateDraft({ rootDir: event.currentTarget.value })
                      }
                    />
                    <PluginButton onClick={() => void pickFolder()}>
                      Pick folder
                    </PluginButton>
                  </div>
                </PluginField>
                <PluginField label="Profile">
                  <select
                    className="plugin-select"
                    value={draft.preprocessProfile}
                    onChange={(event) =>
                      updateDraft({
                        preprocessProfile: event.currentTarget.value,
                      })
                    }
                  >
                    {["documents", "code", "notes", "mixed"].map((profile) => (
                      <option key={profile} value={profile}>
                        {profile}
                      </option>
                    ))}
                  </select>
                </PluginField>
                <PluginField
                  label="Schedule"
                  hint="manual, hourly/daily/weekly/monthly, or a cron expression."
                >
                  <input
                    className="plugin-input plugin-mono"
                    value={draft.schedule}
                    placeholder="manual"
                    onChange={(event) =>
                      updateDraft({ schedule: event.currentTarget.value })
                    }
                  />
                </PluginField>
                <PluginField label="Mode">
                  <select
                    className="plugin-select"
                    value={draft.mode}
                    onChange={(event) =>
                      updateDraft({ mode: event.currentTarget.value })
                    }
                  >
                    {["yolo", "agent", "plan"].map((mode) => (
                      <option key={mode} value={mode}>
                        {mode}
                      </option>
                    ))}
                  </select>
                </PluginField>
                <PluginField label="Enabled">
                  <select
                    className="plugin-select"
                    value={draft.enabled ? "true" : "false"}
                    onChange={(event) =>
                      updateDraft({
                        enabled: event.currentTarget.value === "true",
                      })
                    }
                  >
                    <option value="true">enabled</option>
                    <option value="false">disabled</option>
                  </select>
                </PluginField>
                <PluginField
                  label="Indexer provider"
                  hint="Optional; configure together with model for LLM enrichment."
                >
                  <input
                    className="plugin-input"
                    value={draft.provider}
                    onChange={(event) =>
                      updateDraft({ provider: event.currentTarget.value })
                    }
                  />
                </PluginField>
                <PluginField label="Indexer model">
                  <input
                    className="plugin-input"
                    value={draft.model}
                    onChange={(event) =>
                      updateDraft({ model: event.currentTarget.value })
                    }
                  />
                </PluginField>
              </div>
              <div className="plugin-form-actions">
                <PluginButton
                  variant="primary"
                  disabled={busy !== ""}
                  onClick={() => void save()}
                >
                  {busy === "save" ? "Saving…" : "Save"}
                </PluginButton>
              </div>
            </>
          )}
        </PluginSection>
      </div>

      {draft !== null && draft.id !== "" && (
        <PluginSection
          title="Query the active snapshot"
          desc="Reads bounded evidence from the completed index only."
        >
          <div className="plugin-inline-form">
            <input
              className="plugin-input"
              value={queryText}
              placeholder="Ask what the indexed directory says…"
              onChange={(event) => setQueryText(event.currentTarget.value)}
            />
            <PluginButton
              variant="primary"
              disabled={busy !== "" || queryText.trim() === ""}
              onClick={() => void runQuery()}
            >
              {busy === "query" ? "Querying…" : "Query"}
            </PluginButton>
          </div>
          {queryError !== "" && (
            <div className="plugin-banner plugin-banner-error" role="alert">
              {queryError}
            </div>
          )}
          {queryResult !== null && (
            <div className="plugin-list">
              {queryResult.chunks.length === 0 && (
                <PluginEmpty>
                  No matching chunks in the active snapshot.
                </PluginEmpty>
              )}
              {queryResult.chunks.map((chunk) => (
                <article className="plugin-card" key={chunk.id}>
                  <div className="plugin-card-meta">
                    <code className="plugin-code">
                      {chunk.relativePath ?? "unknown"}
                    </code>
                    <span>
                      lines {chunk.startLine}–{chunk.endLine}
                    </span>
                  </div>
                  <pre className="plugin-pre">{chunk.text}</pre>
                </article>
              ))}
              {queryResult.nodes.length > 0 && (
                <div className="plugin-card-meta">
                  <span>Nodes:</span>
                  {queryResult.nodes.map((node) => (
                    <PluginBadge key={node.id}>
                      {node.kind}: {node.label}
                    </PluginBadge>
                  ))}
                </div>
              )}
            </div>
          )}
        </PluginSection>
      )}
    </PluginPage>
  );
}

function statusLabel(view: KnowledgeBaseView): string {
  if (view.knowledgeBase.enabled === false) return "disabled";
  if (view.snapshot !== null) {
    return `${view.snapshot.status} · ${formatNumber(view.snapshot.fileCount)} files`;
  }
  return view.status || "unindexed";
}

function snapshotTone(
  view: KnowledgeBaseView,
): "neutral" | "success" | "warning" | "danger" | "info" {
  const status = view.snapshot?.status ?? view.status;
  if (status === "completed") return "success";
  if (status === "failed" || status === "error") return "danger";
  if (status === "indexing" || status === "running") return "info";
  if (view.knowledgeBase.enabled === false) return "neutral";
  return "warning";
}
