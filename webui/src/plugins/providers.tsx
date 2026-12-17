// Built-in WebUI plugin: configured provider overrides.
//
// Mirrors the MothX provider settings surface through the Core's secret-safe
// `manage.providers.*` methods. Keys are write-only: the Core projects a masked
// hint and this panel never receives or stores a key after saving.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconApiOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  formatNumber,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginField,
  PluginPage,
  PluginSection,
  useCoreData,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface ProviderModel {
  id: string;
  name: string;
}

interface ProviderView {
  name: string;
  maskedKey?: string | null;
  modelCount?: number;
  models?: ProviderModel[];
  apiKeyConfigured?: boolean;
  baseUrl?: string;
  isDefault?: boolean;
}

interface ProviderDraft {
  originalName: string;
  name: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
}

const API_OPTIONS = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "google-gemini",
  "google-vertex",
] as const;

const EMPTY_DRAFT: ProviderDraft = {
  originalName: "",
  name: "",
  api: "openai-chat",
  baseUrl: "",
  apiKey: "",
  modelsText: "",
};

export const PROVIDERS_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-providers",
  name: "Providers",
  description:
    "Manage configured provider overrides (endpoint, API kind, models, and keys) through the Core.",
  settingsSections: [
    {
      id: "providers",
      label: "Providers",
      order: 20,
      icon: IconApiOutlineMedium,
      component: ProvidersSettings,
    },
  ],
};

function ProvidersSettings({ core }: WebuiPluginComponentProps): ReactNode {
  const query = useCoreData<ProviderView[]>(
    core,
    "provider-overrides",
    async () => {
      const result = await core.call<{ providers: ProviderView[] }>(
        "manage.providers.list",
        {},
      );
      return Array.isArray(result?.providers) ? result.providers : [];
    },
    [],
  );
  const catalog = useCoreData<Record<string, string>>(
    core,
    "provider-catalog-api",
    async () => {
      const entries = await core.call<Array<{ id: string; api?: string }>>(
        "model.catalog",
        {},
      );
      const out: Record<string, string> = {};
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (
            typeof entry?.id === "string" &&
            typeof entry.api === "string" &&
            entry.api !== ""
          ) {
            out[entry.id] = entry.api;
          }
        }
      }
      return out;
    },
    {},
  );
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (draft === null) return;
    if (draft.originalName === "") return;
    const current = query.data.find(
      (provider) => provider.name === draft.originalName,
    );
    if (current === undefined) {
      setDraft(null);
    }
  }, [draft, query.data]);

  const updateDraft = (patch: Partial<ProviderDraft>): void => {
    setDraft((current) => (current === null ? null : { ...current, ...patch }));
    setNotice("");
  };

  const edit = (provider: ProviderView): void => {
    setDraft({
      originalName: provider.name,
      name: provider.name,
      api: catalog.data[provider.name] ?? "openai-chat",
      baseUrl: provider.baseUrl ?? "",
      apiKey: "",
      modelsText: (provider.models ?? [])
        .map((model) =>
          model.name !== "" && model.name !== model.id
            ? `${model.id}|${model.name}`
            : model.id,
        )
        .join("\n"),
    });
    setActionError("");
    setNotice("");
  };

  const newProvider = (): void => {
    setDraft({ ...EMPTY_DRAFT });
    setActionError("");
    setNotice("");
  };

  const save = async (): Promise<void> => {
    if (draft === null || busy !== "") return;
    const id = draft.name.trim();
    if (id === "") {
      setActionError("Provider id is required.");
      return;
    }
    const models = parseModels(draft.modelsText);
    if (models.length === 0) {
      setActionError("Add at least one model id (one per line).");
      return;
    }
    setBusy("save");
    setActionError("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        id,
        provider: {
          api: draft.api,
          baseUrl: draft.baseUrl.trim(),
          models,
        },
      };
      if (draft.originalName !== "" && draft.originalName !== id) {
        payload.previousId = draft.originalName;
      }
      if (draft.apiKey.trim() !== "") payload.apiKey = draft.apiKey.trim();
      const result = await core.call<{ providers: ProviderView[] }>(
        "manage.providers.save",
        payload,
      );
      setDraft({
        originalName: id,
        name: id,
        api: draft.api,
        baseUrl: draft.baseUrl.trim(),
        apiKey: "",
        modelsText: models
          .map((model) =>
            model.name !== model.id ? `${model.id}|${model.name}` : model.id,
          )
          .join("\n"),
      });
      setNotice(`Provider ${id} saved.`);
      catalog.setData({ ...catalog.data, [id]: draft.api });
      if (Array.isArray(result?.providers)) query.setData(result.providers);
      else query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  const remove = async (provider: ProviderView): Promise<void> => {
    if (busy !== "") return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Delete configured provider "${provider.name}"?`)
    ) {
      return;
    }
    setBusy(`delete:${provider.name}`);
    setActionError("");
    setNotice("");
    try {
      const result = await core.call<{ providers: ProviderView[] }>(
        "manage.providers.delete",
        { id: provider.name },
      );
      if (Array.isArray(result?.providers)) query.setData(result.providers);
      else query.reload();
      if (draft?.originalName === provider.name) setDraft(null);
      setNotice(`Provider ${provider.name} deleted.`);
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  const test = async (provider: ProviderView): Promise<void> => {
    if (busy !== "") return;
    setBusy(`test:${provider.name}`);
    setActionError("");
    setNotice("");
    try {
      const result = await core.call<{
        ok: boolean;
        provider: string;
        model: string;
        latencyMs?: number;
        error?: string;
      }>("manage.providers.test", {
        provider: provider.name,
        model: provider.models?.[0]?.id ?? "",
      });
      if (result?.ok === true) {
        setNotice(
          `Provider ${result.provider}/${result.model} replied in ${formatNumber(result.latencyMs ?? 0)} ms.`,
        );
      } else {
        setActionError(
          `Provider test failed: ${result?.error ?? "no completion received"}`,
        );
      }
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  return (
    <PluginPage
      title="Providers"
      subtitle="Global provider overrides; built-in presets stay available through the model catalog."
      actions={
        <>
          <PluginButton variant="primary" onClick={newProvider}>
            New provider
          </PluginButton>
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection title={`Configured overrides (${query.data.length})`}>
        {query.loading && query.data.length === 0 && (
          <PluginEmpty>Loading providers…</PluginEmpty>
        )}
        {!query.loading && query.data.length === 0 && (
          <PluginEmpty>
            No provider overrides configured; the built-in catalog is used.
          </PluginEmpty>
        )}
        <div className="plugin-list">
          {query.data.map((provider) => (
            <article className="plugin-card" key={provider.name}>
              <div className="plugin-card-head">
                <div className="plugin-card-copy">
                  <h3 className="plugin-card-title">
                    {provider.name}
                    {provider.isDefault === true && (
                      <PluginBadge tone="success">default</PluginBadge>
                    )}
                  </h3>
                  <div className="plugin-card-meta">
                    <PluginBadge>
                      {provider.modelCount ?? provider.models?.length ?? 0}{" "}
                      models
                    </PluginBadge>
                    {provider.apiKeyConfigured === true ? (
                      <PluginBadge tone="success">
                        key {provider.maskedKey ?? "configured"}
                      </PluginBadge>
                    ) : (
                      <PluginBadge tone="warning">
                        no key configured
                      </PluginBadge>
                    )}
                    {provider.baseUrl !== undefined &&
                      provider.baseUrl !== "" && (
                        <code className="plugin-code">{provider.baseUrl}</code>
                      )}
                  </div>
                  {provider.models !== undefined &&
                    provider.models.length > 0 && (
                      <p className="plugin-card-desc">
                        {provider.models
                          .map((model) => model.name || model.id)
                          .join(", ")}
                      </p>
                    )}
                </div>
                <div className="plugin-card-actions">
                  <PluginButton
                    disabled={busy !== ""}
                    onClick={() => edit(provider)}
                  >
                    Edit
                  </PluginButton>
                  <PluginButton
                    disabled={
                      busy !== "" || (provider.models?.length ?? 0) === 0
                    }
                    onClick={() => void test(provider)}
                  >
                    {busy === `test:${provider.name}` ? "Testing…" : "Test"}
                  </PluginButton>
                  <PluginButton
                    variant="danger"
                    disabled={busy !== ""}
                    onClick={() => void remove(provider)}
                  >
                    Delete
                  </PluginButton>
                </div>
              </div>
            </article>
          ))}
        </div>
      </PluginSection>

      {draft !== null && (
        <PluginSection
          title={
            draft.originalName === ""
              ? "New provider"
              : `Edit ${draft.originalName}`
          }
          actions={
            <PluginButton
              variant="primary"
              disabled={busy !== ""}
              onClick={() => void save()}
            >
              {busy === "save" ? "Saving…" : "Save provider"}
            </PluginButton>
          }
        >
          <div className="plugin-form-grid">
            <PluginField
              label="Provider id"
              hint="Stable id used by settings and sessions."
            >
              <input
                className="plugin-input plugin-mono"
                value={draft.name}
                placeholder="my-provider"
                onChange={(event) =>
                  updateDraft({ name: event.currentTarget.value })
                }
              />
            </PluginField>
            <PluginField label="API">
              <select
                className="plugin-select"
                value={draft.api}
                onChange={(event) =>
                  updateDraft({ api: event.currentTarget.value })
                }
              >
                {API_OPTIONS.map((api) => (
                  <option key={api} value={api}>
                    {api}
                  </option>
                ))}
              </select>
            </PluginField>
            <PluginField label="Base URL">
              <input
                className="plugin-input plugin-mono"
                value={draft.baseUrl}
                placeholder="https://api.example.com/v1"
                onChange={(event) =>
                  updateDraft({ baseUrl: event.currentTarget.value })
                }
              />
            </PluginField>
            <PluginField
              label="API key"
              hint="Write-only; leave blank to keep the current key."
            >
              <input
                className="plugin-input plugin-mono"
                type="password"
                value={draft.apiKey}
                placeholder={
                  draft.originalName === ""
                    ? "sk-…"
                    : "Leave blank to keep existing key"
                }
                autoComplete="off"
                onChange={(event) =>
                  updateDraft({ apiKey: event.currentTarget.value })
                }
              />
            </PluginField>
            <PluginField
              label="Models"
              hint="One model per line: id or id|display name."
              wide
            >
              <textarea
                className="plugin-textarea plugin-mono"
                rows={4}
                value={draft.modelsText}
                placeholder="deepseek-chat|DeepSeek Chat"
                onChange={(event) =>
                  updateDraft({ modelsText: event.currentTarget.value })
                }
              />
            </PluginField>
          </div>
          <div className="plugin-form-actions">
            <PluginButton
              variant="ghost"
              onClick={() => {
                setDraft(null);
                setActionError("");
              }}
            >
              Close editor
            </PluginButton>
          </div>
        </PluginSection>
      )}
    </PluginPage>
  );
}

function parseModels(text: string): ProviderModel[] {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const index = trimmed.indexOf("|");
    const id = (index === -1 ? trimmed : trimmed.slice(0, index)).trim();
    const name = (index === -1 ? trimmed : trimmed.slice(index + 1)).trim();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: name || id });
  }
  return models;
}
