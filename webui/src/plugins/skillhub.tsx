// Built-in WebUI plugin: SkillHub marketplace browser and configuration.
//
// Ported from the MothX WebUI SkillHub view over the existing Core management
// plane (`manage.skillhub.*`). Search, install, session activation, and
// configuration all stay Core-owned; this plugin only projects them.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  IconGlobeOutlineMedium,
  IconSkillOutlineMedium,
} from "../../vendored/primitives/icons/index.tsx";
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
  useHostState,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface MarketInfo {
  id: string;
  name: string;
  siteUrl: string;
  capabilities?: Record<string, boolean>;
}

interface InstallTarget {
  path: string;
  scope: string;
  label: string;
}

interface InstalledEntry {
  installed?: boolean;
  scope?: string;
  dir?: string;
  market?: string;
  id?: string;
  name?: string;
  version?: string;
  local?: boolean;
  active?: boolean;
  updateAvailable?: boolean;
}

interface SkillSummary {
  market: string;
  id: string;
  slug: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  author: string;
  category: string;
  downloads?: number;
  stars?: number;
  verified?: boolean;
  suspicious?: boolean;
  installed?: InstalledEntry | null;
}

interface SearchPage {
  items: SkillSummary[];
  total?: number;
  page?: number;
  pageSize?: number;
}

interface SkillHubMeta {
  markets: MarketInfo[];
  defaultMarket: string;
  targets: InstallTarget[];
  installed: InstalledEntry[];
  activeSkills: string[];
}

const EMPTY_META: SkillHubMeta = {
  markets: [],
  defaultMarket: "",
  targets: [],
  installed: [],
  activeSkills: [],
};
const EMPTY_PAGE: SearchPage = { items: [], total: 0 };

interface SkillHubSettingsView {
  defaultMarket: string;
  defaultInstallScope: string;
  officialHandles: string[];
  markets: Array<{
    id: string;
    name?: string;
    siteURL?: string;
    enabled?: boolean;
    apiTokenConfigured?: boolean;
  }>;
}

export const SKILLHUB_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-skillhub",
  name: "SkillHub",
  description:
    "Browse and install skills from the configured markets, and manage market settings.",
  panels: [
    {
      id: "skillhub",
      label: "SkillHub",
      order: 70,
      icon: IconGlobeOutlineMedium,
      component: SkillHubPanel,
    },
  ],
  settingsSections: [
    {
      id: "skillhub",
      label: "SkillHub",
      order: 60,
      icon: IconSkillOutlineMedium,
      component: SkillHubSettings,
    },
  ],
};

function SkillHubPanel({ core }: WebuiPluginComponentProps): ReactNode {
  const host = useHostState(core);
  const sessionId = host.activeSessionId;
  const workDir = host.workDir;
  const [market, setMarket] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [targetPath, setTargetPath] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  const meta = useCoreData<SkillHubMeta>(
    core,
    `skillhub-meta:${sessionId}:${workDir}`,
    async () => {
      if (sessionId === "") return EMPTY_META;
      const [markets, targets, installed] = await Promise.all([
        core.call<{ markets: MarketInfo[]; defaultMarket: string }>(
          "manage.skillhub.markets",
          { sessionId, workDir },
        ),
        core.call<{ targets: InstallTarget[] }>("manage.skillhub.targets", {
          sessionId,
          workDir,
        }),
        core.call<{
          installed: InstalledEntry[];
          session: { activeSkills?: string[] };
        }>("manage.skillhub.installed", { sessionId, workDir }),
      ]);
      return {
        markets: Array.isArray(markets?.markets) ? markets.markets : [],
        defaultMarket: markets?.defaultMarket ?? "",
        targets: Array.isArray(targets?.targets) ? targets.targets : [],
        installed: Array.isArray(installed?.installed)
          ? installed.installed
          : [],
        activeSkills: Array.isArray(installed?.session?.activeSkills)
          ? installed.session.activeSkills
          : [],
      };
    },
    EMPTY_META,
  );

  useEffect(() => {
    if (market !== "") return;
    const preferred = meta.data.defaultMarket;
    if (
      preferred !== "" &&
      meta.data.markets.some((entry) => entry.id === preferred)
    ) {
      setMarket(preferred);
      return;
    }
    const first = meta.data.markets[0];
    if (first !== undefined) setMarket(first.id);
  }, [market, meta.data.defaultMarket, meta.data.markets]);

  useEffect(() => {
    if (targetPath !== "") return;
    const preferred =
      meta.data.targets.find((target) => target.scope === "project") ??
      meta.data.targets[0];
    if (preferred !== undefined) setTargetPath(preferred.path);
  }, [targetPath, meta.data.targets]);

  const results = useCoreData<SearchPage>(
    core,
    `skillhub-results:${sessionId}:${workDir}:${market}:${searchQuery}`,
    async () => {
      if (sessionId === "" || market === "") return EMPTY_PAGE;
      return await core.call<SearchPage>("manage.skillhub.search", {
        sessionId,
        workDir,
        market,
        query: searchQuery,
        limit: 20,
        page: 1,
      });
    },
    EMPTY_PAGE,
  );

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
      meta.reload();
      results.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  if (sessionId === "") {
    return (
      <PluginPage
        title="SkillHub"
        subtitle="Browse and install skills from the configured markets."
      >
        <PluginSection>
          <PluginEmpty>
            Open or create a session first; SkillHub installs and activation are
            scoped to a Core-owned workspace and session.
          </PluginEmpty>
        </PluginSection>
      </PluginPage>
    );
  }

  const target =
    meta.data.targets.find((entry) => entry.path === targetPath) ??
    meta.data.targets[0];
  const items = results.data.items ?? [];
  const activeSkills = meta.data.activeSkills;

  return (
    <PluginPage
      title="SkillHub"
      subtitle={`Browse ${market || "a market"} and install skills into the active workspace.`}
      actions={
        <>
          <PluginButton
            disabled={meta.loading}
            onClick={() => {
              meta.reload();
              results.reload();
            }}
          >
            {meta.loading || results.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || meta.error || results.error}
      notice={notice}
    >
      <PluginSection title="Marketplace">
        <div className="plugin-form-grid">
          <PluginField label="Market">
            <select
              className="plugin-select"
              value={market}
              onChange={(event) => {
                setMarket(event.currentTarget.value);
                setSearchQuery("");
                setSearchInput("");
              }}
            >
              {meta.data.markets.length === 0 && (
                <option value="">No markets projected</option>
              )}
              {meta.data.markets.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name || entry.id}
                </option>
              ))}
            </select>
          </PluginField>
          <PluginField label="Search">
            <form
              className="plugin-inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                setSearchQuery(searchInput.trim());
              }}
            >
              <input
                className="plugin-input"
                type="search"
                value={searchInput}
                placeholder="Search skills (empty lists popular skills)"
                onChange={(event) => setSearchInput(event.currentTarget.value)}
              />
              <PluginButton type="submit" variant="primary">
                Search
              </PluginButton>
            </form>
          </PluginField>
          <PluginField
            label="Install target"
            hint={
              target === undefined
                ? "No writable skill directory is projected."
                : `Scope: ${target.scope} · ${target.path}`
            }
          >
            <select
              className="plugin-select"
              value={target?.path ?? ""}
              disabled={meta.data.targets.length === 0}
              onChange={(event) => setTargetPath(event.currentTarget.value)}
            >
              {meta.data.targets.map((entry) => (
                <option key={entry.path} value={entry.path}>
                  {entry.label} ({entry.scope})
                </option>
              ))}
            </select>
          </PluginField>
        </div>
      </PluginSection>

      <PluginSection
        title={`Results (${items.length})`}
        desc={
          searchQuery === ""
            ? "Popular skills for this market."
            : `Matches for "${searchQuery}".`
        }
      >
        {results.loading && items.length === 0 && (
          <PluginEmpty>Loading skills…</PluginEmpty>
        )}
        {!results.loading && items.length === 0 && (
          <PluginEmpty>No skills found.</PluginEmpty>
        )}
        <div className="plugin-list">
          {items.map((item) => {
            const installed = item.installed;
            return (
              <article
                className="plugin-card"
                key={`${item.market}:${item.id}`}
              >
                <div className="plugin-card-head">
                  <div className="plugin-card-copy">
                    <h3 className="plugin-card-title">
                      {item.displayName || item.name || item.id}
                    </h3>
                    <div className="plugin-card-meta">
                      <code className="plugin-code">{item.id}</code>
                      {item.version !== "" && (
                        <PluginBadge>{item.version}</PluginBadge>
                      )}
                      {item.category !== "" && (
                        <PluginBadge>{item.category}</PluginBadge>
                      )}
                      {typeof item.downloads === "number" &&
                        item.downloads > 0 && (
                          <span className="plugin-muted">
                            {formatNumber(item.downloads)} downloads
                          </span>
                        )}
                      {installed?.installed === true && (
                        <PluginBadge tone="success">
                          installed
                          {installed.scope ? ` (${installed.scope})` : ""}
                        </PluginBadge>
                      )}
                      {installed?.updateAvailable === true && (
                        <PluginBadge tone="warning">
                          update available
                        </PluginBadge>
                      )}
                      {item.verified === true && (
                        <PluginBadge tone="info">verified</PluginBadge>
                      )}
                    </div>
                    {item.description !== "" && (
                      <p className="plugin-card-desc">{item.description}</p>
                    )}
                  </div>
                  <div className="plugin-card-actions">
                    <PluginButton
                      variant="primary"
                      disabled={busy !== "" || target === undefined}
                      onClick={() =>
                        void run(
                          `install:${item.id}`,
                          () =>
                            core.call("manage.skillhub.install", {
                              sessionId,
                              workDir,
                              market: item.market || market,
                              id: item.id,
                              scope: target?.scope ?? "project",
                              targetDir: target?.path ?? "",
                              overwrite: installed?.installed === true,
                              activate: true,
                            }),
                          `Installed ${item.displayName || item.name || item.id}.`,
                        )
                      }
                    >
                      {busy === `install:${item.id}`
                        ? "Installing…"
                        : installed?.installed === true
                          ? "Reinstall"
                          : "Install"}
                    </PluginButton>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </PluginSection>

      <PluginSection
        title={`Installed (${meta.data.installed.length})`}
        desc="Installed marketplace skills and the session's active skill selection."
      >
        {meta.data.installed.length === 0 && (
          <PluginEmpty>
            No marketplace skills installed for this workspace.
          </PluginEmpty>
        )}
        <div className="plugin-list">
          {meta.data.installed.map((entry) => {
            const name = entry.name ?? entry.id ?? "";
            const active = activeSkills.includes(name);
            const canUninstall =
              entry.market !== undefined &&
              entry.market !== "" &&
              entry.id !== undefined &&
              entry.id !== "" &&
              entry.local !== true;
            return (
              <article
                className="plugin-card"
                key={`${entry.market ?? "local"}:${entry.dir ?? name}`}
              >
                <div className="plugin-card-head">
                  <div className="plugin-card-copy">
                    <h3 className="plugin-card-title">
                      {name || shortValue(entry)}
                    </h3>
                    <div className="plugin-card-meta">
                      {entry.market !== undefined && entry.market !== "" && (
                        <PluginBadge>{entry.market}</PluginBadge>
                      )}
                      {entry.scope !== undefined && (
                        <PluginBadge>{entry.scope}</PluginBadge>
                      )}
                      {entry.version !== undefined && entry.version !== "" && (
                        <PluginBadge>{entry.version}</PluginBadge>
                      )}
                      <PluginBadge tone={active ? "success" : "neutral"}>
                        {active ? "active in session" : "inactive"}
                      </PluginBadge>
                    </div>
                  </div>
                  <div className="plugin-card-actions">
                    <PluginButton
                      disabled={busy !== "" || name === ""}
                      onClick={() =>
                        void run(
                          `activate:${name}`,
                          () =>
                            active
                              ? core.call("session.skill.set", {
                                  sessionId,
                                  name,
                                  active: false,
                                })
                              : core.call("manage.skillhub.activate", {
                                  sessionId,
                                  id: name,
                                }),
                          `${name} ${active ? "deactivated" : "activated"} in this session.`,
                        )
                      }
                    >
                      {active ? "Deactivate" : "Activate"}
                    </PluginButton>
                    {canUninstall && (
                      <PluginButton
                        variant="danger"
                        disabled={busy !== ""}
                        onClick={() =>
                          void run(
                            `uninstall:${entry.id}`,
                            () =>
                              core.call("manage.skillhub.uninstall", {
                                sessionId,
                                workDir,
                                market: entry.market ?? market,
                                id: entry.id ?? "",
                                ...(entry.scope === undefined ||
                                entry.scope === ""
                                  ? {}
                                  : { scope: entry.scope }),
                              }),
                            `Uninstalled ${name}.`,
                          )
                        }
                      >
                        Uninstall
                      </PluginButton>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </PluginSection>
    </PluginPage>
  );
}

function shortValue(entry: InstalledEntry): string {
  return entry.id ?? entry.market ?? "skill";
}

function SkillHubSettings({ core }: WebuiPluginComponentProps): ReactNode {
  const query = useCoreData<SkillHubSettingsView>(
    core,
    "skillhub-settings",
    async () => {
      const view = await core.call<SkillHubSettingsView>(
        "manage.skillhub.get",
        {},
      );
      return {
        defaultMarket: view?.defaultMarket ?? "",
        defaultInstallScope: view?.defaultInstallScope ?? "",
        officialHandles: Array.isArray(view?.officialHandles)
          ? view.officialHandles
          : [],
        markets: Array.isArray(view?.markets) ? view.markets : [],
      };
    },
    {
      defaultMarket: "",
      defaultInstallScope: "",
      officialHandles: [],
      markets: [],
    },
  );
  const [defaultMarket, setDefaultMarket] = useState("");
  const [defaultInstallScope, setDefaultInstallScope] = useState("project");
  const [handles, setHandles] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setDefaultMarket(query.data.defaultMarket || "skillhub.cn");
    setDefaultInstallScope(query.data.defaultInstallScope || "project");
    setHandles(query.data.officialHandles.join("\n"));
    setDirty(false);
  }, [query.data]);

  const save = async (): Promise<void> => {
    if (saving) return;
    if (defaultMarket.trim() === "") {
      setActionError("Default market is required.");
      return;
    }
    setSaving(true);
    setActionError("");
    setNotice("");
    try {
      await core.call("manage.skillhub.patch", {
        patch: {
          defaultMarket: defaultMarket.trim(),
          defaultInstallScope,
          officialHandles: handles
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== ""),
        },
      });
      setNotice("SkillHub settings saved.");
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
      title="SkillHub"
      subtitle="Market defaults shared by every Core projection."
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
      <PluginSection title="Defaults">
        <div className="plugin-form-grid">
          <PluginField
            label="Default market"
            hint="Market id used when a request does not choose one."
          >
            <input
              className="plugin-input"
              value={defaultMarket}
              placeholder="skillhub.cn"
              onChange={(event) => {
                setDefaultMarket(event.currentTarget.value);
                setDirty(true);
              }}
            />
          </PluginField>
          <PluginField label="Default install scope">
            <select
              className="plugin-select"
              value={defaultInstallScope}
              onChange={(event) => {
                setDefaultInstallScope(event.currentTarget.value);
                setDirty(true);
              }}
            >
              <option value="project">project</option>
              <option value="global">global</option>
            </select>
          </PluginField>
          <PluginField
            label="Official handles"
            hint="One SkillHub user handle per line for official recommendations."
            wide
          >
            <textarea
              className="plugin-textarea plugin-mono"
              rows={3}
              value={handles}
              onChange={(event) => {
                setHandles(event.currentTarget.value);
                setDirty(true);
              }}
            />
          </PluginField>
        </div>
      </PluginSection>
      <PluginSection title="Configured markets">
        {query.loading && query.data.markets.length === 0 && (
          <PluginEmpty>Loading markets…</PluginEmpty>
        )}
        {!query.loading && query.data.markets.length === 0 && (
          <PluginEmpty>
            No custom market entries; the built-in markets use their defaults.
          </PluginEmpty>
        )}
        <div className="plugin-list">
          {query.data.markets.map((entry) => (
            <div className="plugin-card" key={entry.id}>
              <div className="plugin-card-head">
                <div className="plugin-card-copy">
                  <h3 className="plugin-card-title">
                    {entry.name || entry.id}
                  </h3>
                  <div className="plugin-card-meta">
                    <code className="plugin-code">{entry.id}</code>
                    <PluginBadge tone={entry.enabled ? "success" : "neutral"}>
                      {entry.enabled ? "enabled" : "disabled"}
                    </PluginBadge>
                    {entry.apiTokenConfigured === true && (
                      <PluginBadge tone="info">token configured</PluginBadge>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </PluginSection>
    </PluginPage>
  );
}
