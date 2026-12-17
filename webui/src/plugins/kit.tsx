// Shared building blocks for compiled-in WebUI plugins.
//
// These are presentation-only pieces over the `--osaw-*` design tokens. They
// hold no Core facts: each plugin calls the Core through `WebuiCoreService` and
// renders what the Core returned. Keeping the shell primitives here means a
// feature plugin stays small and a visual refinement applies to every panel.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import type {
  WebuiCoreService,
  WebuiHostState,
} from "../dsh-plugin-runtime.ts";

/** Subscribes to the shell's active session/workspace facts. */
export function useHostState(core: WebuiCoreService): WebuiHostState {
  return useSyncExternalStore(
    (listener) => core.subscribe(listener),
    () => core.getState(),
    () => core.getState(),
  );
}

/** Result of one Core-backed read with a manual refresh. */
export interface CoreQueryResult<T> {
  data: T;
  setData: (next: T) => void;
  loading: boolean;
  error: string;
  reload: () => void;
}

/**
 * Loads one value from the Core and reloads it when the key changes or the
 * caller asks. `key` names the inputs (for example session + workspace), so a
 * stale selection never flashes the previous session's projection.
 */
export function useCoreData<T>(
  core: WebuiCoreService,
  key: string,
  load: () => Promise<T>,
  initial: T,
): CoreQueryResult<T> {
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const [tick, setTick] = useState<number>(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const lastKey = useRef<string>("");

  useEffect(() => {
    let cancelled = false;
    if (lastKey.current !== key) {
      lastKey.current = key;
      setData(initialRef.current);
    }
    setLoading(true);
    setError("");
    void Promise.resolve()
      .then(() => loadRef.current())
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(errorMessage(caught));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [core, key, tick]);

  const reload = useCallback(() => {
    setTick((value) => value + 1);
  }, []);

  return { data, setData, loading, error, reload };
}

/** Extracts one readable message from an unknown thrown value. */
export function errorMessage(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  return String(caught ?? "Unknown error");
}

/** Reads a localized `{ zh, en }` label, preferring the browser language. */
export function localized(value: unknown, fallback = ""): string {
  if (value === null || typeof value !== "object") return fallback;
  const record = value as Record<string, unknown>;
  const zh = typeof record.zh === "string" ? record.zh : "";
  const en = typeof record.en === "string" ? record.en : "";
  const language =
    typeof navigator !== "undefined" ? navigator.language.toLowerCase() : "en";
  const chosen = language.startsWith("zh") ? zh || en : en || zh;
  return chosen === "" ? fallback : chosen;
}

/** Formats one ISO timestamp as a compact local date/time. */
export function formatDateTime(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

/** Formats one count with the current locale. */
export function formatNumber(value: unknown): string {
  const number = Number(value ?? 0);
  return new Intl.NumberFormat().format(Number.isFinite(number) ? number : 0);
}

/** Formats a byte count in binary units. */
export function formatBytes(value: unknown): string {
  const bytes = Math.max(0, Number(value ?? 0) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Shortens a long identity for dense rows. */
export function shortId(id: string): string {
  const text = id.trim();
  if (text.length <= 12) return text;
  return `${text.slice(0, 8)}…`;
}

/** Shared page frame for one sidebar-selectable main panel. */
export function PluginPage(props: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  error?: string;
  notice?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <main className="plugin-page" data-opensac-plugin-page="">
      <header className="plugin-header">
        <div className="plugin-header-copy">
          <h1 className="plugin-title">{props.title}</h1>
          {props.subtitle !== undefined && props.subtitle !== "" && (
            <p className="plugin-subtitle">{props.subtitle}</p>
          )}
        </div>
        {props.actions !== undefined && (
          <div className="plugin-header-actions">{props.actions}</div>
        )}
      </header>
      {props.error !== undefined && props.error !== "" && (
        <div className="plugin-banner plugin-banner-error" role="alert">
          {props.error}
        </div>
      )}
      {props.notice !== undefined && props.notice !== "" && (
        <div className="plugin-banner plugin-banner-success" role="status">
          {props.notice}
        </div>
      )}
      {props.children}
    </main>
  );
}

/** One bordered content card inside a plugin page. */
export function PluginSection(props: {
  title?: string;
  desc?: string;
  actions?: ReactNode;
  children: ReactNode;
}): ReactNode {
  return (
    <section className="plugin-section">
      {(props.title !== undefined || props.actions !== undefined) && (
        <div className="plugin-section-head">
          <div className="plugin-section-copy">
            {props.title !== undefined && props.title !== "" && (
              <h2 className="plugin-section-title">{props.title}</h2>
            )}
            {props.desc !== undefined && props.desc !== "" && (
              <p className="plugin-section-desc">{props.desc}</p>
            )}
          </div>
          {props.actions !== undefined && (
            <div className="plugin-section-actions">{props.actions}</div>
          )}
        </div>
      )}
      {props.children}
    </section>
  );
}

/** A compact status/empty line. */
export function PluginEmpty(props: { children: ReactNode }): ReactNode {
  return <p className="plugin-empty">{props.children}</p>;
}

/** A small capsule label. */
export function PluginBadge(props: {
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
  children: ReactNode;
}): ReactNode {
  return (
    <span className="plugin-badge" data-tone={props.tone ?? "neutral"}>
      {props.children}
    </span>
  );
}

/** One labelled form control wrapper. */
export function PluginField(props: {
  label: string;
  hint?: string;
  children: ReactNode;
  wide?: boolean;
}): ReactNode {
  return (
    <label
      className={`plugin-field${props.wide === true ? " plugin-field-wide" : ""}`}
    >
      <span className="plugin-field-label">{props.label}</span>
      {props.children}
      {props.hint !== undefined && props.hint !== "" && (
        <span className="plugin-field-hint">{props.hint}</span>
      )}
    </label>
  );
}

/** A toolbar/action button with the shared plugin control styling. */
export function PluginButton(props: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "default" | "primary" | "danger" | "ghost";
  disabled?: boolean;
  title?: string;
  type?: "button" | "submit";
}): ReactNode {
  return (
    <button
      type={props.type ?? "button"}
      className="plugin-button"
      data-variant={props.variant ?? "default"}
      disabled={props.disabled === true}
      title={props.title}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

/** One key/value summary row. */
export function PluginMeta(props: {
  label: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className="plugin-meta-row">
      <span className="plugin-meta-label">{props.label}</span>
      <span className="plugin-meta-value">{props.children}</span>
    </div>
  );
}
