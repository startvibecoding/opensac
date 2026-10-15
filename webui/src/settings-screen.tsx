// The settings screen (W4): model selection, default mode, and the plugin panel.
//
// Every value here comes from the Core's own projections — the effective settings
// document, the provider catalog, and the plugin door — and every write is a
// sparse patch back through `settings.update`. The browser never reads or writes
// `settings.json` (proposal §12.2 point 6), which is also why a project settings
// file can override what the screen just saved: the Core answers with the
// document that actually took effect.
//
// The plugin panel is read-only on purpose: installing a package means granting
// in-process code trust, and that stays with `opensac plugin install` (§6.5). A
// front end may show the trust and load state, never grant it.

import { useEffect, useSyncExternalStore } from "react";

import { Button } from "../vendored/primitives/Button.tsx";
import { Pill } from "../vendored/primitives/Pill.tsx";
import { SegmentedControl } from "../vendored/primitives/SegmentedControl.tsx";
import { StateDot } from "../vendored/primitives/StateDot.tsx";
import { Tag } from "../vendored/primitives/Tag.tsx";
import { MODE_OPTIONS, type SettingsStore } from "./settings-store.ts";

/** Props for the settings screen. */
export interface SettingsScreenProps {
  store: SettingsStore;
  /** Called when the user leaves the screen. */
  onBack: () => void;
}

/** Renders the settings document, the model picker, and the plugin panel. */
export function SettingsScreen({
  store,
  onBack,
}: SettingsScreenProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
  useEffect(() => {
    void store.load();
  }, [store]);

  const providerName = stringOf(state.document.defaultProvider);
  const modelID = stringOf(state.document.defaultModel);
  const mode = stringOf(state.document.defaultMode) || "yolo";
  const provider = state.providers.find((entry) => entry.id === providerName);
  const models = provider?.models ?? [];

  return (
    <main className="settings">
      <header className="settings-header">
        <h1>Settings</h1>
        <Button variant="outline" type="button" onClick={onBack}>
          Back to conversation
        </Button>
      </header>

      {state.error !== "" && (
        <p className="settings-error" role="alert">
          {state.error}
        </p>
      )}
      {state.loading && <p className="settings-note">Loading…</p>}

      <section className="settings-section">
        <h2>Provider</h2>
        <ul className="settings-providers">
          {state.providers.map((entry) => (
            <li key={entry.id}>
              <Button
                variant={entry.id === providerName ? "primary" : "outline"}
                type="button"
                disabled={!entry.configured}
                onClick={() => {
                  const first = entry.models[0];
                  if (first === undefined) return;
                  void store.selectModel(entry.id, first.id);
                }}
              >
                {entry.id}
                {entry.isDefault ? " (default)" : ""}
              </Button>
              {!entry.configured && <Tag tone="quiet">not configured</Tag>}
            </li>
          ))}
        </ul>
      </section>

      <section className="settings-section">
        <h2>Model</h2>
        {models.length === 0 ? (
          <p className="settings-note">
            No models projected for {providerName || "this provider"}.
          </p>
        ) : (
          <ul className="settings-models">
            {models.map((model) => (
              <li key={model.id}>
                <Button
                  variant={model.id === modelID ? "primary" : "outline"}
                  type="button"
                  onClick={() => void store.selectModel(providerName, model.id)}
                >
                  {model.name}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-section">
        <h2>Default mode</h2>
        <SegmentedControl
          id="default-mode"
          label="Default execution mode"
          value={mode}
          options={MODE_OPTIONS.map((option) => ({
            value: option,
            label: option,
          }))}
          onChange={(next) => void store.selectMode(next)}
        />
        <p className="settings-note">
          Applies to new sessions; a session keeps the mode it was created with.
        </p>
      </section>

      <section className="settings-section">
        <h2>Plugins</h2>
        {state.plugins.length === 0 ? (
          <p className="settings-note">
            No plugin packages discovered. Install one with{" "}
            <code>opensac plugin install &lt;package-directory&gt;</code>.
          </p>
        ) : (
          <ul className="settings-plugins">
            {state.plugins.map((plugin) => (
              <li key={plugin.id}>
                <StateDot
                  state={
                    plugin.loaded ? "done" : plugin.trusted ? "warning" : "idle"
                  }
                />
                <span className="settings-plugin-body">
                  <span className="settings-plugin-id">{plugin.id}</span>
                  <span className="settings-plugin-meta">
                    {plugin.source} · api {plugin.apiVersion} ·{" "}
                    {plugin.contributes.join(", ")}
                  </span>
                  {plugin.reason !== "" && (
                    <span className="settings-plugin-reason">
                      {plugin.reason}
                    </span>
                  )}
                </span>
                <Pill active={plugin.loaded}>
                  {plugin.loaded
                    ? "loaded"
                    : plugin.trusted
                      ? "trusted"
                      : "not trusted"}
                </Pill>
              </li>
            ))}
          </ul>
        )}
        <p className="settings-note">
          Trust is granted by the CLI only: a browser can show a plugin's state,
          never authorize in-process code.
        </p>
      </section>

      {state.saving && <p className="settings-note">Saving…</p>}
    </main>
  );
}

/** Reads one string field of the settings document. */
function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
