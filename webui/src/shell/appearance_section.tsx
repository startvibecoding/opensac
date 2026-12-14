// The appearance theme section of the settings screen.
//
// This is an OpenSAC-owned thin component: it reads the Core's appearance
// projection from the settings store and writes only the sparse appearance
// selection through the Core. It does not import any plugin JavaScript and does
// not own a second theme state.

import type { CoreAppearanceTheme } from "../core-client.ts";
import type { SettingsState, SettingsStore } from "../settings-store.ts";

/** Props for the appearance theme section. */
export interface AppearanceThemesProps {
  store: SettingsStore;
  state: SettingsState;
}

/** Renders installed themes, the active selection, and incompatible packages. */
export function AppearanceThemes({
  store,
  state,
}: AppearanceThemesProps): React.ReactNode {
  const appearance = state.appearance;
  return (
    <div className="appearanceSection">
      <div className="appearanceSectionHeader">
        <div>
          <div className="appearanceSectionTitle">Theme plugins</div>
          <p className="appearanceSectionDesc">
            WebUI themes contributed by trusted installed plugins.
          </p>
        </div>
        <button
          type="button"
          className="appearanceButton"
          data-active={appearance.selectedId === "" ? "true" : undefined}
          disabled={state.saving || appearance.selectedId === ""}
          onClick={() => void store.selectAppearance(null)}
        >
          {appearance.selectedId === "" ? "Default enabled" : "Use default"}
        </button>
      </div>

      {!appearance.available && (
        <p className="appearanceSectionDesc">
          Appearance plugins are unavailable on this Core.
        </p>
      )}

      {appearance.available && appearance.themes.length === 0 && (
        <p className="appearanceSectionDesc">
          No appearance themes are installed. Install an appearance plugin and
          restart the Core to see it here.
        </p>
      )}

      {appearance.themes.length > 0 && (
        <div className="appearanceList">
          {appearance.themes.map((theme) => (
            <AppearanceCard
              key={theme.id}
              theme={theme}
              selected={theme.id === appearance.selectedId}
              saving={state.saving}
              onSelect={() => void store.selectAppearance(theme.id)}
              onClear={() => void store.selectAppearance(null)}
            />
          ))}
        </div>
      )}

      {appearance.incompatible.length > 0 && (
        <div className="appearanceIncompatible">
          <div className="appearanceSectionTitle">
            Incompatible appearance plugins
          </div>
          {appearance.incompatible.map((entry) => (
            <p key={entry.pluginId} className="appearanceIncompatibleItem">
              <strong>{entry.pluginId}</strong>: {entry.reason}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function AppearanceCard(props: {
  theme: CoreAppearanceTheme;
  selected: boolean;
  saving: boolean;
  onSelect: () => void;
  onClear: () => void;
}): React.ReactNode {
  const { theme, selected, saving } = props;
  const meta = [
    theme.description,
    `v${theme.version}`,
    theme.pluginId,
    theme.modes.join("/"),
    theme.wallpaper === null ? "" : "wallpaper",
  ].filter((part) => part !== "");
  const light = theme.variables.light ?? theme.variables.dark ?? {};
  const background = light["--osaw-alias-bg-base"] ?? "transparent";
  const accent = light["--osaw-alias-brand-primary"] ?? "transparent";
  return (
    <div className="appearanceCard" data-selected={selected || undefined}>
      <div
        className="appearanceSwatch"
        aria-hidden="true"
        style={{
          background: `linear-gradient(135deg, ${background} 0 55%, ${accent} 55% 100%)`,
        }}
      />
      <div className="appearanceCardText">
        <span className="appearanceCardName">{theme.name}</span>
        <span className="appearanceCardMeta">{meta.join(" · ")}</span>
        {theme.compatibility?.unsupported !== undefined &&
          theme.compatibility.unsupported.length > 0 && (
            <span className="appearanceCardMeta">
              Adapted; not imported:{" "}
              {theme.compatibility.unsupported.join("; ")}
            </span>
          )}
      </div>
      <button
        type="button"
        className="appearanceButton"
        data-active={selected ? "true" : undefined}
        disabled={saving}
        onClick={selected ? props.onClear : props.onSelect}
      >
        {selected ? "Disable" : "Enable"}
      </button>
    </div>
  );
}
