// Built-in WebUI plugin: global memory document editor.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconThinkOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  formatBytes,
  formatDateTime,
  PluginButton,
  PluginEmpty,
  PluginMeta,
  PluginPage,
  PluginSection,
  useCoreData,
  useHostState,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface MemoryView {
  content: string;
  path: string;
  source: string;
  size: number;
  updatedAt: string;
}

export const MEMORY_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-memory",
  name: "Memory",
  description:
    "Edit the Core-owned persistent memory document used by agent sessions.",
  settingsSections: [
    {
      id: "memory",
      label: "Memory",
      order: 50,
      icon: IconThinkOutlineMedium,
      component: MemorySettings,
    },
  ],
};

function MemorySettings({ core }: WebuiPluginComponentProps): ReactNode {
  const host = useHostState(core);
  const query = useCoreData<MemoryView>(
    core,
    `memory:${host.workDir}`,
    async () => {
      const view = await core.call<MemoryView>("manage.memory.get", {
        cwd: host.workDir,
      });
      return {
        content: view?.content ?? "",
        path: view?.path ?? "",
        source: view?.source ?? "",
        size: Number(view?.size ?? 0),
        updatedAt: view?.updatedAt ?? "",
      };
    },
    { content: "", path: "", source: "", size: 0, updatedAt: "" },
  );
  const [content, setContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setContent(query.data.content);
    setDirty(false);
  }, [query.data]);

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setActionError("");
    setNotice("");
    try {
      await core.call("manage.memory.put", {
        cwd: host.workDir,
        content,
      });
      setNotice("Memory saved.");
      setDirty(false);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PluginPage
      title="Memory"
      subtitle="Persistent notes shared across sessions in this workspace."
      actions={
        <PluginButton
          variant="primary"
          disabled={saving || !dirty}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save"}
        </PluginButton>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection>
        <div className="plugin-meta-list">
          <PluginMeta label="Path">
            <code className="plugin-code">{query.data.path || "—"}</code>
          </PluginMeta>
          <PluginMeta label="Source">{query.data.source || "—"}</PluginMeta>
          <PluginMeta label="Size">{formatBytes(query.data.size)}</PluginMeta>
          <PluginMeta label="Updated">
            {formatDateTime(query.data.updatedAt) || "—"}
          </PluginMeta>
        </div>
      </PluginSection>
      <PluginSection
        title="Memory document"
        actions={
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Reload"}
          </PluginButton>
        }
      >
        {query.loading && content === "" && (
          <PluginEmpty>Loading memory…</PluginEmpty>
        )}
        <textarea
          className="plugin-textarea plugin-textarea-large plugin-mono"
          value={content}
          spellCheck={false}
          placeholder="Write durable notes for future sessions…"
          aria-label="Memory content"
          onChange={(event) => {
            setContent(event.currentTarget.value);
            setDirty(true);
            setNotice("");
          }}
        />
      </PluginSection>
    </PluginPage>
  );
}
