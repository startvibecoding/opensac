// The settings overlay (dsh `ui-settings-general` `SettingsRoot`), rebuilt over
// the OpenSAC Core settings document.
//
// The overlay mask, the 800×800 panel, the 188px nav rail, the nav cells, the
// header close control, and the scrolling options column are all the vendored
// upstream sheet (`webui/vendored/screens/settings/SettingsRoot.module.css`),
// with the row rhythm from `AppearanceRow`/`FontSizeRow`/`PreferenceRow`.
//
// Every value comes from the Core's own projections — the effective settings
// document, the provider catalog, and the plugin door — and every write is a
// sparse patch back through `settings.update`. The plugin panel is read-only:
// trust is granted by the CLI only.

import { useEffect, useState, useSyncExternalStore } from "react";

import {
  IconCloseOutlineRegular,
  IconDataOutlineMedium,
  IconPersonalizationOutlineMedium,
  IconSettingsOutlineMedium,
} from "../../vendored/primitives/icons/index.tsx";
import appearanceCss from "../../vendored/screens/theme-client/AppearanceRow.module.css";
import preferenceCss from "../../vendored/screens/chat/PreferenceRow.module.css";
import sectionCss from "../../vendored/screens/settings/GeneralSection.module.css";
import settingsCss from "../../vendored/screens/settings/SettingsRoot.module.css";
import type { CoreAppearanceSnapshot } from "../core-client.ts";
import { MODE_OPTIONS, type SettingsStore } from "../settings-store.ts";
import { PluginsSection } from "./plugins_section.tsx";
import { AppearanceThemes } from "./appearance_section.tsx";
import { applyTheme, readTheme, type ThemePreference } from "./theme.ts";

/** The settings sections the rail offers. */
type SectionId = "general" | "models" | "plugins";

/** The rail rows, in order. */
const SECTIONS: ReadonlyArray<{ id: SectionId; label: string }> = [
  { id: "general", label: "General" },
  { id: "models", label: "Models" },
  { id: "plugins", label: "Plugins" },
];

/** Props for the settings overlay. */
export interface SettingsScreenProps {
  store: SettingsStore;
  /** Called when the user closes the panel. */
  onClose: () => void;
}

/** Renders the settings panel with a nav rail and its section content. */
export function SettingsScreen({
  store,
  onClose,
}: SettingsScreenProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  const [active, setActive] = useState<SectionId>("general");
  useEffect(() => {
    void store.load();
  }, [store]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className={settingsCss.overlay} role="presentation">
      <div className={settingsCss.mask} aria-hidden="true" onClick={onClose} />
      <div className={settingsCss.panel} role="dialog" aria-modal="true">
        <nav className={settingsCss.nav}>
          <div className={settingsCss.navTitle}>Settings</div>
          <div className={settingsCss.navList}>
            {SECTIONS.map((section) => (
              <button
                key={section.id}
                type="button"
                className={`${settingsCss.navCell} ${
                  section.id === active ? settingsCss.active : ""
                }`}
                aria-current={section.id === active ? "true" : undefined}
                onClick={() => setActive(section.id)}
              >
                <span className={settingsCss.navIcon}>
                  {navIcon(section.id)}
                </span>
                <span className={settingsCss.navLabel}>{section.label}</span>
              </button>
            ))}
          </div>
        </nav>
        <div className={settingsCss.content}>
          <div className={settingsCss.header}>
            <div className={settingsCss.actions}>
              {state.saving && (
                <span className={preferenceCss.desc}>Saving…</span>
              )}
            </div>
            <button
              type="button"
              className={settingsCss.close}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
              <span className={settingsCss.hiddenLabel}>Close</span>
            </button>
          </div>
          <div className={settingsCss.options}>
            {state.error !== "" && (
              <p className={preferenceCss.desc} role="alert">
                {state.error}
              </p>
            )}
            {active === "general" && (
              <GeneralSection store={store} state={state} />
            )}
            {active === "models" && (
              <ModelsSection store={store} state={state} />
            )}
            {active === "plugins" && (
              <PluginsSection plugins={state.plugins} loading={state.loading} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The nav glyph for one section. */
function navIcon(id: SectionId): React.ReactNode {
  if (id === "models") return <IconDataOutlineMedium size={16} />;
  if (id === "plugins") return <IconPersonalizationOutlineMedium size={16} />;
  return <IconSettingsOutlineMedium size={16} />;
}

/** The settings document shape this screen reads. */
interface SettingsView {
  document: Record<string, unknown>;
  providers: Array<{
    id: string;
    configured: boolean;
    isDefault: boolean;
    models: Array<{ id: string; name: string }>;
  }>;
  plugins: Array<{
    id: string;
    source: string;
    apiVersion: number;
    contributes: string[];
    trusted: boolean;
    loaded: boolean;
    enabled: boolean;
    reason: string;
  }>;
  appearance: CoreAppearanceSnapshot;
  loading: boolean;
  saving: boolean;
  error: string;
  needsPassword: boolean;
}

/** General: appearance, font size, and the default execution mode. */
function GeneralSection(props: {
  store: SettingsStore;
  state: SettingsView;
}): React.ReactNode {
  const [preference, setPreference] = useState<ThemePreference>(() =>
    readTheme(),
  );
  const mode = stringOf(props.state.document["defaultMode"]) || "yolo";
  const choose = (next: ThemePreference): void => {
    setPreference(next);
    applyTheme(next);
  };
  return (
    <div className={sectionCss.section}>
      <div className={appearanceCss.group}>
        <div className={appearanceCss.title}>Appearance</div>
        <div className={appearanceCss.cubeRow}>
          {(["light", "dark", "system"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={`${appearanceCss.themeCube} ${
                preference === option ? appearanceCss.selected : ""
              }`}
              onClick={() => choose(option)}
            >
              {option[0]?.toUpperCase()}
              {option.slice(1)}
            </button>
          ))}
        </div>
      </div>

      <div className={preferenceCss.row}>
        <div className={preferenceCss.rowText}>
          <span className={preferenceCss.title}>Default execution mode</span>
          <span className={preferenceCss.desc}>
            Applies to new sessions; a session keeps the mode it was created
            with.
          </span>
        </div>
        <select
          className={preferenceCss.selector}
          aria-label="Default execution mode"
          value={mode}
          onChange={(event) => void props.store.selectMode(event.target.value)}
        >
          {MODE_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>

      <AppearanceThemes store={props.store} state={props.state} />
    </div>
  );
}

/** Models: the provider catalog and the model picker. */
function ModelsSection(props: {
  store: SettingsStore;
  state: SettingsView;
}): React.ReactNode {
  const providerName = stringOf(props.state.document["defaultProvider"]);
  const modelID = stringOf(props.state.document["defaultModel"]);
  const provider = props.state.providers.find(
    (entry) => entry.id === providerName,
  );
  const models = provider?.models ?? [];
  return (
    <div className={sectionCss.section}>
      <div className={preferenceCss.row}>
        <div className={preferenceCss.rowText}>
          <span className={preferenceCss.title}>Provider</span>
          <span className={preferenceCss.desc}>
            The provider new sessions default to.
          </span>
        </div>
        <select
          className={preferenceCss.selector}
          aria-label="Provider"
          value={providerName}
          disabled={props.state.providers.length === 0}
          onChange={(event) => {
            const entry = props.state.providers.find(
              (item) => item.id === event.target.value,
            );
            const first = entry?.models[0];
            if (entry === undefined || first === undefined) return;
            void props.store.selectModel(entry.id, first.id);
          }}
        >
          {props.state.providers.map((entry) => (
            <option
              key={entry.id}
              value={entry.id}
              disabled={!entry.configured}
            >
              {entry.id}
              {entry.isDefault ? " (default)" : ""}
            </option>
          ))}
        </select>
      </div>
      <div className={preferenceCss.row}>
        <div className={preferenceCss.rowText}>
          <span className={preferenceCss.title}>Model</span>
          <span className={preferenceCss.desc}>
            {models.length === 0
              ? "No models projected for this provider."
              : "The model new sessions default to."}
          </span>
        </div>
        <select
          className={preferenceCss.selector}
          aria-label="Model"
          value={modelID}
          disabled={models.length === 0}
          onChange={(event) =>
            void props.store.selectModel(providerName, event.target.value)
          }
        >
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** Reads one string field of the settings document. */
function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
