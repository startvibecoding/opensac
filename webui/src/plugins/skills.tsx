// Built-in WebUI plugin: workspace/global skill registry management.
//
// Reads the Core's skill projection (`manage.skills.list`) for the active
// workspace and toggles disabled skills through `manage.skills.set`. The
// marketplace half lives in its own `builtin:webui-skillhub` plugin.

import { useState } from "react";
import type { ReactNode } from "react";
import { IconSkillOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginPage,
  PluginSection,
  useCoreData,
  useHostState,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface SkillRow {
  name: string;
  description: string;
  source: string;
  enabled: boolean;
}

interface SkillListResult {
  cwd: string;
  skills: SkillRow[];
}

const EMPTY_SKILLS: SkillListResult = { cwd: "", skills: [] };

export const SKILLS_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-skills",
  name: "Skills",
  description:
    "Inspect the skills discovered for the active workspace and toggle their enabled state.",
  panels: [
    {
      id: "skills",
      label: "Skills",
      order: 40,
      icon: IconSkillOutlineMedium,
      component: SkillsPanel,
    },
  ],
};

function SkillsPanel({ core }: WebuiPluginComponentProps): ReactNode {
  const host = useHostState(core);
  const workDir = host.workDir;
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  const query = useCoreData<SkillListResult>(
    core,
    `skills:${workDir}`,
    async () => {
      const result = await core.call<SkillListResult>("manage.skills.list", {
        cwd: workDir,
      });
      return {
        cwd: result?.cwd ?? workDir,
        skills: Array.isArray(result?.skills) ? result.skills : [],
      };
    },
    EMPTY_SKILLS,
  );

  const normalized = filter.trim().toLocaleLowerCase();
  const skills = query.data.skills.filter(
    (skill) =>
      normalized === "" ||
      skill.name.toLocaleLowerCase().includes(normalized) ||
      skill.description.toLocaleLowerCase().includes(normalized) ||
      skill.source.toLocaleLowerCase().includes(normalized),
  );
  const enabledCount = query.data.skills.filter(
    (skill) => skill.enabled,
  ).length;

  const toggle = async (skill: SkillRow): Promise<void> => {
    if (busy !== "") return;
    setBusy(`toggle:${skill.name}`);
    setActionError("");
    setNotice("");
    try {
      await core.call("manage.skills.set", {
        cwd: workDir,
        name: skill.name,
        enabled: !skill.enabled,
      });
      setNotice(`${skill.name} ${skill.enabled ? "disabled" : "enabled"}.`);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  return (
    <PluginPage
      title="Skills"
      subtitle="Skills discovered from global and project skill directories, and the built-in bundle."
      actions={
        <>
          <PluginBadge tone="info">
            {enabledCount}/{query.data.skills.length} enabled
          </PluginBadge>
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection
        title="Workspace skills"
        desc={
          query.data.cwd !== ""
            ? `Resolved for ${query.data.cwd}`
            : "Project skill directories for the active workspace."
        }
        actions={
          <input
            className="plugin-input plugin-input-compact"
            type="search"
            value={filter}
            placeholder="Filter skills"
            aria-label="Filter skills"
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
        }
      >
        {query.loading && query.data.skills.length === 0 && (
          <PluginEmpty>Loading skills…</PluginEmpty>
        )}
        {!query.loading && query.data.skills.length === 0 && (
          <PluginEmpty>No skills found for this workspace yet.</PluginEmpty>
        )}
        {query.data.skills.length > 0 && skills.length === 0 && (
          <PluginEmpty>No skills match that filter.</PluginEmpty>
        )}
        <div className="plugin-list">
          {skills.map((skill) => (
            <article className="plugin-card" key={skill.name}>
              <div className="plugin-card-head">
                <div className="plugin-card-copy">
                  <h3 className="plugin-card-title">{skill.name}</h3>
                  <div className="plugin-card-meta">
                    <PluginBadge>{skill.source || "unknown"}</PluginBadge>
                    <PluginBadge tone={skill.enabled ? "success" : "neutral"}>
                      {skill.enabled ? "enabled" : "disabled"}
                    </PluginBadge>
                  </div>
                  {skill.description !== "" && (
                    <p className="plugin-card-desc">{skill.description}</p>
                  )}
                </div>
                <div className="plugin-card-actions">
                  <PluginButton
                    disabled={busy !== ""}
                    onClick={() => void toggle(skill)}
                  >
                    {busy === `toggle:${skill.name}`
                      ? "Saving…"
                      : skill.enabled
                        ? "Disable"
                        : "Enable"}
                  </PluginButton>
                </div>
              </div>
            </article>
          ))}
        </div>
      </PluginSection>
    </PluginPage>
  );
}
