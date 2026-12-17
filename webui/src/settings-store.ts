// The React-free settings store (W4).
//
// The settings screen reads and writes the Core's settings document
// (`manage.settings.get` / `manage.settings.patch`) and its provider catalog
// (`model.catalog`); it never touches `settings.json` itself (proposal §12.2
// point 6). The Core owns the file, the sparse-patch semantics, and the
// effective-vs-global distinction, so this store holds exactly one mutable
// fact: the document the Core last projected.
//
// Writes are sparse patches, never whole documents: replacing the document from
// a front end would drop every field the screen does not happen to render.

import {
  type CoreAppearanceResource,
  type CoreAppearanceSnapshot,
  type CorePluginEntry,
  type CorePluginWebuiClient,
} from "./core-client.ts";

/** One provider entry of the catalog as the screen renders it. */
export interface ProviderRow {
  id: string;
  configured: boolean;
  isDefault: boolean;
  models: Array<{ id: string; name: string }>;
}

/** One plugin row as the management panel renders it. */
export interface PluginRow {
  id: string;
  source: string;
  apiVersion: number;
  contributes: string[];
  trusted: boolean;
  loaded: boolean;
  /** Whether discovery kept the package (a declaration may disable it). */
  enabled: boolean;
  reason: string;
  /** DSH WebUI client-half compatibility metadata, when declared. */
  webuiClient?: CorePluginWebuiClient;
}

/** Everything the settings screen renders. */
export interface SettingsState {
  /** The effective settings document the Core projected. */
  document: Record<string, unknown>;
  /** The provider/model catalog the Core projected. */
  providers: ProviderRow[];
  /** The plugin packages the Core projected; empty when it cannot. */
  plugins: PluginRow[];
  /** Installed appearance themes and the selected id. */
  appearance: CoreAppearanceSnapshot;
  /** True while a Core call is in flight. */
  loading: boolean;
  /** True while a settings patch is being applied. */
  saving: boolean;
  /** Last error, surfaced in the screen. */
  error: string;
  /** True once the Core has refused a call for want of credentials. */
  needsPassword: boolean;
}

/** The store's transport surface (a `CoreClient` satisfies it). */
export interface SettingsTransport {
  settings(workDir?: string): Promise<Record<string, unknown>>;
  updateSettings(
    updates: Record<string, unknown>,
    workDir?: string,
  ): Promise<Record<string, unknown>>;
  modelCatalog(workDir?: string): Promise<
    Array<{
      id: string;
      configured: boolean;
      isDefault: boolean;
      models: Array<{ id: string; name: string }>;
    }>
  >;
  plugins(): Promise<CorePluginEntry[]>;
  /** Optional plugin enablement write (present on the real Core client). */
  setPluginEnabled?(id: string, enabled: boolean): Promise<CorePluginEntry[]>;
  appearances(): Promise<CoreAppearanceSnapshot>;
  setAppearance(
    id: string | null,
    enabled?: boolean,
  ): Promise<CoreAppearanceSnapshot>;
  fetchAppearanceResource(
    themeId: string,
    resource?: string,
  ): Promise<CoreAppearanceResource>;
  /** Hands a freshly entered Core password to the transport, in memory only. */
  setPassword?(password: string): void;
}

/** Options for {@link SettingsStore}. */
export interface SettingsStoreOptions {
  transport: SettingsTransport;
  /** The work directory whose settings are read and written. */
  workDir: string;
}

/** The execution modes the product offers, in the order the TUI lists them. */
export const MODE_OPTIONS = ["agent", "yolo", "os"] as const;

/** Owns the settings document, the model catalog, and the plugin projection. */
export class SettingsStore {
  readonly #transport: SettingsTransport;
  #workDir: string;
  readonly #listeners = new Set<() => void>();
  #state: SettingsState;
  #snapshot: SettingsState;
  #revision = 0;

  constructor(options: SettingsStoreOptions) {
    this.#transport = options.transport;
    this.#workDir = options.workDir;
    this.#state = {
      document: {},
      providers: [],
      plugins: [],
      appearance: {
        available: false,
        selectedId: "",
        themes: [],
        incompatible: [],
      },
      loading: false,
      saving: false,
      error: "",
      needsPassword: false,
    };
    this.#snapshot = this.#state;
  }

  /** The current immutable snapshot. */
  getState(): SettingsState {
    return this.#snapshot;
  }

  /** Subscribes to changes; returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Reads the settings document, the catalog, and the plugin projection. */
  async load(): Promise<void> {
    const revision = ++this.#revision;
    this.#commit({ loading: true });
    try {
      const document = await this.#transport.settings(this.#workDir);
      if (revision !== this.#revision) return;
      this.#commit({
        document,
        loading: false,
        error: "",
        needsPassword: false,
      });
    } catch (error) {
      if (revision !== this.#revision) return;
      if (isAuthError(error)) {
        this.#commit({ loading: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // The catalog and the plugin panel are secondary: a failure there must not
    // blank the settings the user came to read.
    try {
      const providers = await this.#transport.modelCatalog(this.#workDir);
      if (revision !== this.#revision) return;
      this.#commit({ providers: providers.map(toProviderRow) });
    } catch {
      if (revision !== this.#revision) return;
      this.#commit({ providers: [] });
    }
    try {
      const plugins = await this.#transport.plugins();
      if (revision !== this.#revision) return;
      this.#commit({ plugins: plugins.map(toPluginRow) });
    } catch {
      if (revision !== this.#revision) return;
      // A Core without the management method (or one that refuses it) simply has
      // no plugin panel; that is not an error the user must see.
      this.#commit({ plugins: [] });
    }
    await this.#loadAppearance(revision);
  }

  /** Refreshes only the appearance projection (used by the shell at boot). */
  async loadAppearance(): Promise<void> {
    this.#commit({ loading: false });
    await this.#loadAppearance(++this.#revision);
  }

  async #loadAppearance(revision: number): Promise<void> {
    try {
      const appearance = await this.#transport.appearances();
      if (revision !== this.#revision) return;
      this.#commit({ appearance });
    } catch {
      if (revision !== this.#revision) return;
      this.#commit({
        appearance: {
          available: false,
          selectedId: "",
          themes: [],
          incompatible: [],
        },
      });
    }
  }

  /** Enables one theme or clears the selection (`null`). */
  async selectAppearance(id: string | null): Promise<void> {
    const revision = ++this.#revision;
    this.#commit({ saving: true, loading: false });
    try {
      const appearance = await this.#transport.setAppearance(id);
      if (revision !== this.#revision) return;
      this.#commit({ appearance, saving: false, error: "" });
    } catch (error) {
      if (revision !== this.#revision) return;
      if (isAuthError(error)) {
        this.#commit({ saving: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        saving: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Loads one declared wallpaper resource for the selected theme. */
  async loadWallpaper(
    themeId: string,
  ): Promise<{ mediaType: string; contentBase64: string }> {
    const resource = await this.#transport.fetchAppearanceResource(
      themeId,
      "wallpaper",
    );
    return {
      mediaType: resource.mediaType,
      contentBase64: resource.contentBase64,
    };
  }

  /**
   * Applies one sparse settings patch and re-projects the document.
   *
   * The Core answers with the refreshed effective document, so the screen shows
   * what actually took effect rather than what it asked for — a project settings
   * file can override a global patch.
   */
  async patch(updates: Record<string, unknown>): Promise<void> {
    const revision = ++this.#revision;
    this.#commit({ saving: true, loading: false });
    try {
      const document = await this.#transport.updateSettings(
        updates,
        this.#workDir,
      );
      if (revision !== this.#revision) return;
      this.#commit({ document, saving: false, error: "" });
    } catch (error) {
      if (revision !== this.#revision) return;
      if (isAuthError(error)) {
        this.#commit({ saving: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        saving: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Retries the settings read with a freshly entered password. */
  async signIn(password: string): Promise<void> {
    this.#transport.setPassword?.(password);
    await this.load();
  }

  /** Switches the work directory used by the next settings read/patch. */
  setWorkDir(workDir: string): void {
    const next = workDir.trim();
    if (next !== "") this.#workDir = next;
  }

  /** Enables/disables one installed plugin package through the Core. */
  async setPluginEnabled(id: string, enabled: boolean): Promise<void> {
    if (this.#transport.setPluginEnabled === undefined) {
      this.#commit({
        error: "plugin enablement is not available on this Core",
      });
      return;
    }
    this.#commit({ saving: true });
    try {
      const plugins = await this.#transport.setPluginEnabled(id, enabled);
      this.#commit({
        plugins: plugins.map(toPluginRow),
        saving: false,
        error: "",
      });
    } catch (error) {
      if (isAuthError(error)) {
        this.#commit({ saving: false, needsPassword: true, error: "" });
        return;
      }
      this.#commit({
        saving: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Toggles a compiled-in Runtime capability that is backed by a settings
   * field. Built-ins without a settings switch (always-installed core tools,
   * session capabilities) return a visible reason instead of pretending.
   */
  async setBuiltinPluginEnabled(id: string, enabled: boolean): Promise<void> {
    const document = this.#state.document;
    const objectField = (field: string): Record<string, unknown> => {
      const raw = document[field];
      return raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? { ...(raw as Record<string, unknown>) }
        : {};
    };
    let updates: Record<string, unknown> | undefined;
    switch (id) {
      case "builtin:context-files":
        updates = {
          contextFiles: { ...objectField("contextFiles"), enabled },
        };
        break;
      case "builtin:compaction":
        updates = { compaction: { ...objectField("compaction"), enabled } };
        break;
      case "builtin:plan-tool":
        updates = { enablePlanTool: enabled };
        break;
      case "builtin:web-tools":
        updates = { webSearch: { ...objectField("webSearch"), enabled } };
        break;
      case "builtin:image-generation":
        updates = {
          imageGeneration: { ...objectField("imageGeneration"), enabled },
        };
        break;
      case "builtin:artifact":
        updates = { enableArtifact: enabled };
        break;
      default:
        this.#commit({
          error: `${id} is not switchable from the WebUI; use its own configuration or session capability controls`,
        });
        return;
    }
    await this.patch(updates);
    if (this.#state.error !== "") return;
    try {
      const plugins = await this.#transport.plugins();
      this.#commit({ plugins: plugins.map(toPluginRow) });
    } catch {
      // The settings patch already succeeded; the inventory can refresh later.
    }
  }

  /** Sets the default provider and model in one sparse patch. */
  async selectModel(providerName: string, modelID: string): Promise<void> {
    await this.patch({ defaultProvider: providerName, defaultModel: modelID });
  }

  /** Sets the product default execution mode. */
  async selectMode(mode: string): Promise<void> {
    await this.patch({ defaultMode: mode });
  }

  /** Enables/disables the built-in web tools + hosted web search. */
  async setWebSearchEnabled(enabled: boolean): Promise<void> {
    await this.patch({ webSearchEnabled: enabled });
  }

  /** Enables/disables Agent-mode AI approval review. */
  async setAiAutoReview(enabled: boolean): Promise<void> {
    await this.patch({ aiAutoReview: enabled });
  }

  /** Applies a patch and notifies subscribers. */
  #commit(patch: Partial<SettingsState>): void {
    this.#state = { ...this.#state, ...patch };
    this.#snapshot = this.#state;
    for (const listener of this.#listeners) listener();
  }
}

/** Projects one catalog entry as a provider row. */
export function toProviderRow(entry: {
  id: string;
  configured: boolean;
  isDefault: boolean;
  models: Array<{ id: string; name: string }>;
}): ProviderRow {
  return {
    id: entry.id,
    configured: entry.configured === true,
    isDefault: entry.isDefault === true,
    models: (entry.models ?? []).map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
    })),
  };
}

/** Projects one Core plugin entry as a management row. */
export function toPluginRow(entry: CorePluginEntry): PluginRow {
  return {
    id: entry.id,
    source: entry.source ?? "",
    apiVersion: entry.apiVersion ?? 0,
    contributes: entry.contributes ?? [],
    trusted: entry.trusted === true,
    loaded: entry.loaded === true,
    enabled: entry.enabled !== false,
    reason: entry.reason ?? "",
    ...(entry.webuiClient === undefined
      ? {}
      : { webuiClient: entry.webuiClient }),
  };
}

/** Reports whether one failure is the Core refusing a call for credentials. */
function isAuthError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "CoreClientAuthError" ||
      /HTTP (?:401|403)\b/.test(error.message))
  );
}
