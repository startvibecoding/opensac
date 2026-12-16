// Built-in WebUI plugin: usage statistics.
//
// Projects the Core's `manage.stats.summary` and `manage.stats.timeseries`
// surfaces (the same projections the MothX stats view reads from its API).

import { useState } from "react";
import type { ReactNode } from "react";
import { IconDataOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  formatNumber,
  PluginButton,
  PluginEmpty,
  PluginMeta,
  PluginPage,
  PluginSection,
  useCoreData,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface StatsSummary {
  sessions: number;
  runs: number;
  tokens: { input: number; output: number; total: number };
  cost: number;
  since?: string;
  until?: string;
}

interface StatsPoint {
  date: string;
  runs: number;
  tokens: number;
  cost: number;
}

interface StatsTimeseries {
  group: string;
  points: StatsPoint[];
  from?: string;
  to?: string;
}

interface StatsData {
  summary: StatsSummary;
  series: StatsTimeseries;
}

const EMPTY_SUMMARY: StatsSummary = {
  sessions: 0,
  runs: 0,
  tokens: { input: 0, output: 0, total: 0 },
  cost: 0,
};
const EMPTY_DATA: StatsData = {
  summary: EMPTY_SUMMARY,
  series: { group: "day", points: [] },
};

const RANGES = [
  { id: "today", label: "Today" },
  { id: "week", label: "7 days" },
  { id: "month", label: "30 days" },
  { id: "all", label: "All time" },
] as const;

type RangeId = (typeof RANGES)[number]["id"];

export const STATS_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-stats",
  name: "Stats",
  description: "Usage summary and token trend from the Core stats projection.",
  panels: [
    {
      id: "stats",
      label: "Stats",
      order: 10,
      icon: IconDataOutlineMedium,
      component: StatsPanel,
    },
  ],
};

function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function rangeParams(range: RangeId): Record<string, string> {
  if (range === "all") return {};
  const today = new Date();
  const end = dateKey(today);
  if (range === "today") return { from: end, to: end };
  const start = new Date(today);
  start.setDate(today.getDate() - (range === "month" ? 29 : 6));
  return { from: dateKey(start), to: end };
}

function StatsPanel({ core }: WebuiPluginComponentProps): ReactNode {
  const [range, setRange] = useState<RangeId>("week");
  const query = useCoreData<StatsData>(
    core,
    `stats:${range}`,
    async () => {
      const params = rangeParams(range);
      const [summary, series] = await Promise.all([
        core.call<StatsSummary>("manage.stats.summary", params),
        core.call<StatsTimeseries>("manage.stats.timeseries", {
          ...params,
          groupBy: range === "today" ? "1h" : "day",
        }),
      ]);
      return {
        summary: normalizeSummary(summary),
        series: {
          group: series?.group ?? "day",
          points: Array.isArray(series?.points) ? series.points : [],
          ...(series?.from === undefined ? {} : { from: series.from }),
          ...(series?.to === undefined ? {} : { to: series.to }),
        },
      };
    },
    EMPTY_DATA,
  );
  const { summary, series } = query.data;
  const points = series.points;
  const maxTokens = Math.max(1, ...points.map((point) => point.tokens));

  return (
    <PluginPage
      title="Usage statistics"
      subtitle="Local request, session, and token usage projected by the Core."
      actions={
        <>
          <div className="plugin-tabs" role="tablist" aria-label="Stats range">
            {RANGES.map((option) => (
              <button
                key={option.id}
                type="button"
                className="plugin-tab"
                data-active={option.id === range ? "true" : undefined}
                role="tab"
                aria-selected={option.id === range}
                onClick={() => setRange(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={query.error}
    >
      <div className="plugin-stat-grid">
        <div className="plugin-stat-card">
          <span className="plugin-stat-label">Sessions</span>
          <strong className="plugin-stat-value">
            {formatNumber(summary.sessions)}
          </strong>
        </div>
        <div className="plugin-stat-card">
          <span className="plugin-stat-label">Runs</span>
          <strong className="plugin-stat-value">
            {formatNumber(summary.runs)}
          </strong>
        </div>
        <div className="plugin-stat-card">
          <span className="plugin-stat-label">Total tokens</span>
          <strong className="plugin-stat-value">
            {formatNumber(summary.tokens.total)}
          </strong>
        </div>
        <div className="plugin-stat-card">
          <span className="plugin-stat-label">Input / output</span>
          <strong className="plugin-stat-value">
            {formatNumber(summary.tokens.input)} /{" "}
            {formatNumber(summary.tokens.output)}
          </strong>
        </div>
      </div>

      <PluginSection title="Token trend" desc={`Grouped by ${series.group}.`}>
        {query.loading && points.length === 0 && (
          <PluginEmpty>Loading usage history…</PluginEmpty>
        )}
        {!query.loading && points.length === 0 && (
          <PluginEmpty>No usage recorded for this range.</PluginEmpty>
        )}
        {points.length > 0 && (
          <>
            <div className="plugin-chart" aria-label="Token usage by period">
              {points.map((point, index) => (
                <div
                  className="plugin-chart-column"
                  key={`${point.date}:${index}`}
                  title={`${point.date}: ${formatNumber(point.tokens)} tokens, ${formatNumber(point.runs)} runs`}
                >
                  <div className="plugin-chart-track">
                    <div
                      className="plugin-chart-bar"
                      style={{
                        height: `${Math.max(2, Math.round((point.tokens / maxTokens) * 100))}%`,
                      }}
                    />
                  </div>
                  <span className="plugin-chart-label">
                    {shortDate(point.date)}
                  </span>
                </div>
              ))}
            </div>
            <div className="plugin-table-wrap">
              <table className="plugin-table">
                <thead>
                  <tr>
                    <th>Period</th>
                    <th>Runs</th>
                    <th>Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {points.map((point, index) => (
                    <tr key={`${point.date}:row:${index}`}>
                      <td className="plugin-mono">{point.date}</td>
                      <td>{formatNumber(point.runs)}</td>
                      <td>{formatNumber(point.tokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </PluginSection>

      <PluginSection title="Scope">
        <div className="plugin-meta-list">
          <PluginMeta label="From">
            {summary.since ?? series.from ?? "—"}
          </PluginMeta>
          <PluginMeta label="Until">
            {summary.until ?? series.to ?? "—"}
          </PluginMeta>
          <PluginMeta label="Cost">
            {summary.cost === 0 ? "not projected" : String(summary.cost)}
          </PluginMeta>
        </div>
      </PluginSection>
    </PluginPage>
  );
}

function normalizeSummary(value: StatsSummary): StatsSummary {
  return {
    sessions: Number(value?.sessions ?? 0),
    runs: Number(value?.runs ?? 0),
    tokens: {
      input: Number(value?.tokens?.input ?? 0),
      output: Number(value?.tokens?.output ?? 0),
      total: Number(value?.tokens?.total ?? 0),
    },
    cost: Number(value?.cost ?? 0),
    ...(typeof value?.since === "string" ? { since: value.since } : {}),
    ...(typeof value?.until === "string" ? { until: value.until } : {}),
  };
}

function shortDate(date: string): string {
  const text = String(date);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match !== null) return `${match[2]}-${match[3]}`;
  return text.length > 10 ? text.slice(5) : text;
}
