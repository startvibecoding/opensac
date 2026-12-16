// Built-in WebUI plugin: environment-variable document management.
//
// Mirrors the MothX WebUI environment settings tab via the Core's value-free
// `manage.env.get` projection and the sparse `manage.env.patch` write.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconCodeOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginField,
  PluginPage,
  PluginSection,
  useCoreData,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface EnvVariable {
  name: string;
  valueConfigured: boolean;
}

interface EnvRow {
  name: string;
  value: string;
  original: boolean;
  removed: boolean;
  touched: boolean;
}

export const ENV_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-env",
  name: "Environment",
  description:
    "Manage the global environment-variable document exposed to tool processes.",
  settingsSections: [
    {
      id: "env",
      label: "Environment",
      order: 40,
      icon: IconCodeOutlineMedium,
      component: EnvSettings,
    },
  ],
};

function EnvSettings({ core }: WebuiPluginComponentProps): ReactNode {
  const query = useCoreData<EnvVariable[]>(
    core,
    "env-document",
    async () => {
      const result = await core.call<{ variables: EnvVariable[] }>(
        "manage.env.get",
        {},
      );
      return Array.isArray(result?.variables) ? result.variables : [];
    },
    [],
  );
  const [rows, setRows] = useState<EnvRow[]>([]);
  const [dirty, setDirty] = useState(false);
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setRows(
      query.data.map((variable) => ({
        name: variable.name,
        value: "",
        original: true,
        removed: false,
        touched: false,
      })),
    );
    setDirty(false);
  }, [query.data]);

  const updateRow = (name: string, patch: Partial<EnvRow>): void => {
    setRows((current) =>
      current.map((row) => (row.name === name ? { ...row, ...patch } : row)),
    );
    setDirty(true);
    setNotice("");
  };

  const addVariable = (): void => {
    const name = newName.trim();
    if (name === "") return;
    if (rows.some((row) => row.name === name)) {
      setActionError(`Environment variable ${name} already exists.`);
      return;
    }
    setRows((current) => [
      ...current,
      {
        name,
        value: newValue,
        original: false,
        removed: false,
        touched: true,
      },
    ]);
    setNewName("");
    setNewValue("");
    setDirty(true);
    setActionError("");
    setNotice("");
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setActionError("");
    setNotice("");
    try {
      const set = rows
        .filter((row) => !row.removed && (row.touched || !row.original))
        .map((row) => ({ name: row.name, value: row.value }));
      const unset = rows
        .filter((row) => row.removed && row.original)
        .map((row) => row.name);
      await core.call("manage.env.patch", { set, unset });
      setNotice("Environment variables saved.");
      setDirty(false);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const visible = rows.filter((row) => !row.removed);

  return (
    <PluginPage
      title="Environment"
      subtitle="Global variables stored by the Core; secret values are never projected back."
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
      <PluginSection title="Add variable">
        <div className="plugin-form-grid">
          <PluginField label="Name">
            <input
              className="plugin-input plugin-mono"
              value={newName}
              placeholder="MY_VARIABLE"
              autoComplete="off"
              onChange={(event) => setNewName(event.currentTarget.value)}
            />
          </PluginField>
          <PluginField label="Value">
            <input
              className="plugin-input plugin-mono"
              type="password"
              value={newValue}
              placeholder="Value"
              autoComplete="off"
              onChange={(event) => setNewValue(event.currentTarget.value)}
            />
          </PluginField>
        </div>
        <div className="plugin-form-actions">
          <PluginButton disabled={newName.trim() === ""} onClick={addVariable}>
            Add variable
          </PluginButton>
        </div>
      </PluginSection>

      <PluginSection
        title={`Variables (${visible.length})`}
        actions={
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        }
      >
        {query.loading && rows.length === 0 && (
          <PluginEmpty>Loading environment variables…</PluginEmpty>
        )}
        {!query.loading && visible.length === 0 && (
          <PluginEmpty>No environment variables are configured.</PluginEmpty>
        )}
        <div className="plugin-list">
          {visible.map((row) => (
            <div className="plugin-row" key={row.name}>
              <code className="plugin-code plugin-code-grow">{row.name}</code>
              {row.original && row.value === "" && (
                <PluginBadge tone="info">value configured</PluginBadge>
              )}
              <input
                className="plugin-input plugin-mono"
                type="password"
                value={row.value}
                placeholder={row.original ? "Type to replace value" : "Value"}
                autoComplete="off"
                aria-label={`Value for ${row.name}`}
                onChange={(event) =>
                  updateRow(row.name, {
                    value: event.currentTarget.value,
                    touched: true,
                  })
                }
              />
              {row.original && row.value === "" && (
                <PluginButton
                  variant="ghost"
                  onClick={() => updateRow(row.name, { touched: true })}
                >
                  Clear
                </PluginButton>
              )}
              <PluginButton
                variant="danger"
                onClick={() => updateRow(row.name, { removed: true })}
              >
                Remove
              </PluginButton>
            </div>
          ))}
        </div>
      </PluginSection>
    </PluginPage>
  );
}
