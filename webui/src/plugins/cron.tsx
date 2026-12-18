// Built-in WebUI plugin: Cron scheduler management.
//
// Mirrors the MothX WebUI cron view over the existing OpenSAC Core management
// plane (`manage.cron.*`): the Core owns schedules, run status, and execution;
// this panel only projects them.

import { useState } from "react";
import type { ReactNode } from "react";
import { IconAlarmClockOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  formatDateTime,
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

interface CronJobView {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  oneshot: boolean;
  mode: string;
  enabled: boolean;
  runCount: number;
  lastStatus: string;
  sessionId?: string;
  workDir?: string;
  createdAt?: string;
  lastRun?: string;
  nextRun?: string;
  lastError?: string;
}

interface CronListResult {
  enabled: boolean;
  running: boolean;
  jobs: CronJobView[];
}

const EMPTY_CRON: CronListResult = { enabled: true, running: false, jobs: [] };

export const CRON_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-cron",
  name: "Cron",
  description:
    "Create, run, and manage scheduled agent prompts through the Core cron scheduler.",
  panels: [
    {
      id: "cron",
      label: "Cron",
      order: 20,
      icon: IconAlarmClockOutlineMedium,
      component: CronPanel,
    },
  ],
};

function CronPanel({ core }: WebuiPluginComponentProps): ReactNode {
  const query = useCoreData<CronListResult>(
    core,
    "cron",
    () => core.call<CronListResult>("manage.cron.list", {}),
    EMPTY_CRON,
  );
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [schedule, setSchedule] = useState("");
  const [mode, setMode] = useState("yolo");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  const jobs = query.data.jobs ?? [];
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

  const createJob = async (): Promise<void> => {
    if (name.trim() === "" || prompt.trim() === "") return;
    await run(
      "create",
      () =>
        core.call("manage.cron.create", {
          name: name.trim(),
          prompt,
          schedule: schedule.trim(),
          mode,
          enabled: true,
        }),
      `Created cron job ${name.trim()}.`,
    );
    setName("");
    setPrompt("");
    setSchedule("");
    setMode("yolo");
  };

  const removeJob = (job: CronJobView): void => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Delete cron job "${job.name}"?`)
    ) {
      return;
    }
    void run(
      `remove:${job.id}`,
      () => core.call("manage.cron.remove", { id: job.id }),
      `Deleted cron job ${shortId(job.id)}.`,
    );
  };

  return (
    <PluginPage
      title="Cron"
      subtitle="Scheduled agent prompts owned by the Core scheduler."
      actions={
        <>
          <PluginBadge
            tone={
              query.data.enabled
                ? query.data.running
                  ? "success"
                  : "neutral"
                : "warning"
            }
          >
            {!query.data.enabled
              ? "disabled"
              : query.data.running
                ? "running"
                : "idle"}
          </PluginBadge>
          <PluginButton
            variant="default"
            disabled={query.loading}
            onClick={query.reload}
          >
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection
        title="New cron job"
        desc="An empty schedule creates a one-shot job; otherwise use a cron expression or @hourly/@daily/@weekly/@monthly."
      >
        <div className="plugin-form-grid">
          <PluginField label="Name">
            <input
              className="plugin-input"
              value={name}
              placeholder="Morning summary"
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </PluginField>
          <PluginField label="Schedule">
            <input
              className="plugin-input plugin-mono"
              value={schedule}
              placeholder="0 9 * * * or @daily"
              onChange={(event) => setSchedule(event.currentTarget.value)}
            />
          </PluginField>
          <PluginField label="Mode">
            <select
              className="plugin-select"
              value={mode}
              onChange={(event) => setMode(event.currentTarget.value)}
            >
              <option value="yolo">yolo</option>
              <option value="agent">agent</option>
              <option value="os">os</option>
            </select>
          </PluginField>
          <PluginField label="Prompt" wide>
            <textarea
              className="plugin-textarea"
              rows={4}
              value={prompt}
              placeholder="Review the open issues and summarize what needs attention."
              onChange={(event) => setPrompt(event.currentTarget.value)}
            />
          </PluginField>
        </div>
        <div className="plugin-form-actions">
          <PluginButton
            variant="primary"
            disabled={busy !== "" || name.trim() === "" || prompt.trim() === ""}
            onClick={() => void createJob()}
          >
            {busy === "create" ? "Creating…" : "Create job"}
          </PluginButton>
        </div>
      </PluginSection>

      <PluginSection
        title={`Jobs (${jobs.length})`}
        actions={
          <PluginButton
            variant="ghost"
            disabled={query.loading}
            onClick={query.reload}
          >
            Reload
          </PluginButton>
        }
      >
        {query.loading && jobs.length === 0 && (
          <PluginEmpty>Loading cron jobs…</PluginEmpty>
        )}
        {!query.loading && jobs.length === 0 && (
          <PluginEmpty>No cron jobs yet.</PluginEmpty>
        )}
        <div className="plugin-list">
          {jobs.map((job) => (
            <article className="plugin-card" key={job.id}>
              <div className="plugin-card-head">
                <div className="plugin-card-copy">
                  <h3 className="plugin-card-title">{job.name}</h3>
                  <div className="plugin-card-meta">
                    <code className="plugin-code">{shortId(job.id)}</code>
                    <PluginBadge tone={job.enabled ? "success" : "neutral"}>
                      {job.enabled ? "enabled" : "disabled"}
                    </PluginBadge>
                    <PluginBadge>{job.mode || "yolo"}</PluginBadge>
                    <PluginBadge>{scheduleLabel(job)}</PluginBadge>
                    {job.lastStatus !== "" && (
                      <PluginBadge
                        tone={job.lastStatus === "failed" ? "danger" : "info"}
                      >
                        {job.lastStatus}
                      </PluginBadge>
                    )}
                  </div>
                </div>
                <div className="plugin-card-actions">
                  <PluginButton
                    variant="ghost"
                    disabled={busy !== ""}
                    onClick={() =>
                      void run(
                        `run:${job.id}`,
                        () => core.call("manage.cron.run", { id: job.id }),
                        `Triggered ${job.name}.`,
                      )
                    }
                  >
                    {busy === `run:${job.id}` ? "Running…" : "Run now"}
                  </PluginButton>
                  <PluginButton
                    variant="ghost"
                    disabled={busy !== ""}
                    onClick={() =>
                      void run(
                        `toggle:${job.id}`,
                        () =>
                          core.call("manage.cron.update", {
                            id: job.id,
                            enabled: !job.enabled,
                          }),
                        `${job.name} ${job.enabled ? "disabled" : "enabled"}.`,
                      )
                    }
                  >
                    {job.enabled ? "Disable" : "Enable"}
                  </PluginButton>
                  <PluginButton
                    variant="danger"
                    disabled={busy !== ""}
                    onClick={() => removeJob(job)}
                  >
                    Delete
                  </PluginButton>
                </div>
              </div>
              <div className="plugin-meta-grid">
                <span>Runs: {job.runCount ?? 0}</span>
                {job.createdAt !== undefined && (
                  <span>Created: {formatDateTime(job.createdAt)}</span>
                )}
                {job.lastRun !== undefined && (
                  <span>Last run: {formatDateTime(job.lastRun)}</span>
                )}
                {job.nextRun !== undefined && (
                  <span>Next run: {formatDateTime(job.nextRun)}</span>
                )}
                {job.workDir !== undefined && job.workDir !== "" && (
                  <span className="plugin-span-all">
                    Workspace:{" "}
                    <code className="plugin-code">{job.workDir}</code>
                  </span>
                )}
              </div>
              <details className="plugin-details">
                <summary>Prompt</summary>
                <pre className="plugin-pre">{job.prompt}</pre>
              </details>
              {job.lastError !== undefined && job.lastError !== "" && (
                <pre className="plugin-pre plugin-pre-error">
                  {job.lastError}
                </pre>
              )}
            </article>
          ))}
        </div>
      </PluginSection>
    </PluginPage>
  );
}

function scheduleLabel(job: CronJobView): string {
  if (job.oneshot) return "one-shot";
  return job.schedule === "" ? "one-shot" : job.schedule;
}
