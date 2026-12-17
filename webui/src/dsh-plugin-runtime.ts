// DSH WebUI client-plugin runtime.
//
// A dsh WebUI plugin is a package whose `exports["./client"]` bundle registers a
// lazy-CJS factory through `window.__ModuleLoader__.load({ id, factory })` and
// exports a standard Cordis client plugin (`apply`, optional `inject`). This
// module evaluates those bundles only for trusted, enabled packages the Core
// projected, resolves their external modules from a small baseline table (React,
// the vendored dsh primitives, Cordis), and mounts each package as a fiber on a
// browser-side Cordis `Context`.
//
// The UI surface is the same dsh slot model: plugins call `ctx.slots.inject` /
// `ctx.slots.register` and the shell renders the slots it owns (settings cards,
// settings sections, sidebar actions, overlays). Services that need a dsh host
// (`remote`, `settingsScope`, `connection`) are explicit, narrow projections of
// the OpenSAC Core rather than a second backend.

import { Context, Service } from "@deepseek-ai/cordis";
import * as React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as Cordis from "@deepseek-ai/cordis";
import clsx from "clsx";

import * as ButtonModule from "../vendored/primitives/Button.tsx";
import * as CheckboxModule from "../vendored/primitives/Checkbox.tsx";
import * as CodeFileIconModule from "../vendored/primitives/CodeFileIcon.tsx";
import * as CodeToolbarModule from "../vendored/primitives/CodeToolbar.tsx";
import * as CommandTextModule from "../vendored/primitives/CommandText.tsx";
import * as ConfigFieldModule from "../vendored/primitives/ConfigField.tsx";
import * as ConnectionIndicatorModule from "../vendored/primitives/ConnectionIndicator.tsx";
import * as DiffBlockModule from "../vendored/primitives/DiffBlock.tsx";
import * as DisclosureRowModule from "../vendored/primitives/DisclosureRow.tsx";
import * as FileTypeIconModule from "../vendored/primitives/FileTypeIcon.tsx";
import * as FoldToggleModule from "../vendored/primitives/FoldToggle.tsx";
import * as HoverCardModule from "../vendored/primitives/HoverCard.tsx";
import * as HoverCardGroupModule from "../vendored/primitives/HoverCardGroup.tsx";
import * as ImageLightboxModule from "../vendored/primitives/ImageLightbox.tsx";
import * as ImagePreviewModule from "../vendored/primitives/ImagePreview.tsx";
import * as InlineEditorModule from "../vendored/primitives/InlineEditor.tsx";
import * as InputModule from "../vendored/primitives/Input.tsx";
import * as LinkIconModule from "../vendored/primitives/LinkIcon.tsx";
import * as MenuModule from "../vendored/primitives/Menu.tsx";
import * as MenuGroupModule from "../vendored/primitives/MenuGroup.tsx";
import * as MenuSurfaceModule from "../vendored/primitives/MenuSurface.tsx";
import * as ModalModule from "../vendored/primitives/Modal.tsx";
import * as PathLabelModule from "../vendored/primitives/PathLabel.tsx";
import * as PillModule from "../vendored/primitives/Pill.tsx";
import * as ReadBlockModule from "../vendored/primitives/ReadBlock.tsx";
import * as SearchBlockModule from "../vendored/primitives/SearchBlock.tsx";
import * as SegmentedControlModule from "../vendored/primitives/SegmentedControl.tsx";
import * as SegmentedTabsModule from "../vendored/primitives/SegmentedTabs.tsx";
import * as ShortcutKeysModule from "../vendored/primitives/ShortcutKeys.tsx";
import * as SiteGlyphModule from "../vendored/primitives/SiteGlyph.tsx";
import * as StateDotModule from "../vendored/primitives/StateDot.tsx";
import * as SwitchModule from "../vendored/primitives/Switch.tsx";
import * as TagModule from "../vendored/primitives/Tag.tsx";
import * as TerminalBlockModule from "../vendored/primitives/TerminalBlock.tsx";
import * as TextShimmerModule from "../vendored/primitives/TextShimmer.tsx";
import * as ToastModule from "../vendored/primitives/Toast.tsx";
import * as TooltipModule from "../vendored/primitives/Tooltip.tsx";
import * as WebBlockModule from "../vendored/primitives/WebBlock.tsx";
import * as BrandWordmarkModule from "../vendored/primitives/BrandWordmark.tsx";
import * as FishLogoModule from "../vendored/primitives/FishLogo.tsx";
import * as MarkdownModule from "../vendored/primitives/markdown/MarkdownText.tsx";
import * as IconsModule from "../vendored/primitives/icons/index.tsx";
import type { CorePluginEntry, CoreWebuiPluginBundle } from "./core-client.ts";
import { builtinWebuiCordisPlugin } from "./plugins/define.tsx";
import type { BuiltinWebuiPlugin } from "./plugins/types.ts";

/** Transport surface the WebUI plugin host needs (a `CoreClient` satisfies it). */
export interface DshPluginTransport {
  plugins(): Promise<CorePluginEntry[]>;
  pluginBundle(id: string): Promise<CoreWebuiPluginBundle>;
  /** Calls one Core JSON-RPC method for compiled-in WebUI plugins. */
  call?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

/** The host facts compiled-in WebUI plugins may read. */
export interface WebuiHostState {
  /** The active Core session, or empty for a brand-new conversation. */
  activeSessionId: string;
  /** The workspace directory the shell currently serves. */
  workDir: string;
}

/** The Core projection service provided to built-in WebUI plugins. */
export interface WebuiCoreService {
  /** Calls one Core JSON-RPC method (the Core owns every canonical fact). */
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  /** Current host-state snapshot (stable identity until it changes). */
  getState(): WebuiHostState;
  /** Subscribes to active-session/workspace changes. */
  subscribe(listener: () => void): () => void;
  /** Asks the shell to select a persisted session (for fork results). */
  selectSession(sessionId: string): void;
}

/** One registered slot contribution (dsh `ctx.slots.register`). */
export interface DshSlotEntry {
  readonly name: string;
  readonly id?: string;
  readonly key?: string;
  readonly order: number;
  readonly priority: number;
  readonly label: string | (() => string) | undefined;
  readonly locale: string | undefined;
  readonly inject: (() => Record<string, unknown>) | undefined;
  readonly store?: unknown;
  readonly children?: unknown;
  /** Original registration options, matching dsh's `entry.options` shape. */
  readonly options: Record<string, unknown>;
  readonly component: unknown;
  readonly pluginId: string;
  readonly sequence: number;
}

/** Options accepted by dsh's `ctx.slots.register(options, Component)`. */
export interface DshSlotRegistrationOptions {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  priority?: number;
  label?: string | (() => string);
  locale?: string;
  inject?: () => Record<string, unknown>;
  store?: unknown;
  children?: unknown;
  select?: unknown;
}

/**
 * The dsh slot inventory the WebUI declares. Unknown slots registered by a
 * plugin are still accepted while the slot exists in this set; the shell only
 * renders the slots it has an owner for (settings cards/rows/sections, sidebar
 * actions, overlays).
 */
export const DSH_DECLARED_SLOTS: ReadonlySet<string> = new Set([
  "root",
  "shell.overlay",
  "sidebar",
  "sidebar.brand.mark",
  "sidebar.brand.name",
  "sidebar.workspaces",
  "sidebar.settings",
  "sidebar.footer.action",
  "sidebar.panellist",
  "details",
  "main",
  "settings.section",
  "settings.plugins.tab",
  "settings.plugin.item",
  "settings.general.item",
  "settings.action",
  "settings.onboarding",
  "settings.trigger",
  "settings.header",
  "settings.close",
  "conversation",
  "conversation.composer",
  "conversation.composer.bar",
  "conversation.composer.dock",
  "conversation.input",
  "conversation.input.left",
  "conversation.input.right",
  "conversation.input.dock",
  "conversation.input.attachments",
  "conversation.session.header.actions",
  "conversation.session.header.utilities",
  "conversation.chat.assistant-actions",
  "conversation.view",
  "tool.call.toolview",
]);

function emptyProps(): Record<string, unknown> {
  return {};
}

/** The browser-side `ctx.slots` service backed by a reversible Cordis effect. */
export class DshSlotsService extends Service {
  readonly _entries = new Map<string, DshSlotEntry[]>();
  readonly _listeners = new Set<() => void>();
  readonly _slotListeners = new Map<string, Set<() => void>>();
  readonly _declared: ReadonlySet<string>;
  _sequence = 0;

  constructor(
    ctx: Context,
    declared: ReadonlySet<string> = DSH_DECLARED_SLOTS,
  ) {
    super(ctx, "slots");
    this._declared = declared;
  }

  /** Registers one entry; the effect belongs to the calling plugin fiber. */
  register(
    options: DshSlotRegistrationOptions,
    component: unknown,
  ): () => Promise<void> {
    if (options === null || typeof options !== "object") {
      throw new TypeError("slots.register expects an options object");
    }
    const name = typeof options.name === "string" ? options.name.trim() : "";
    if (name === "") throw new TypeError("slots.register requires name");
    const kind = this._declared.has(name)
      ? slotKind(name)
      : inferSlotKind(options);
    if (
      kind === "keyed" &&
      (typeof options.key !== "string" || options.key === "")
    ) {
      throw new TypeError(`slot ${name} is keyed and requires a non-empty key`);
    }
    if (
      kind === "list" &&
      (typeof options.id !== "string" || options.id === "")
    ) {
      throw new TypeError(`slot ${name} is a list and requires a non-empty id`);
    }
    if (kind === "chain" && typeof options.select !== "function") {
      throw new TypeError(`slot ${name} is a chain and requires select()`);
    }
    const order = finiteNumber(options.order);
    const priority = finiteNumber(options.priority);
    const normalizedOptions: Record<string, unknown> = {
      ...(options as unknown as Record<string, unknown>),
      name,
      order,
      priority,
    };
    const entry: DshSlotEntry = {
      name,
      ...(typeof options.id === "string" ? { id: options.id } : {}),
      ...(typeof options.key === "string" ? { key: options.key } : {}),
      order,
      priority,
      label: options.label,
      locale: typeof options.locale === "string" ? options.locale : undefined,
      inject: typeof options.inject === "function" ? options.inject : undefined,
      ...(options.store === undefined ? {} : { store: options.store }),
      ...(options.children === undefined ? {} : { children: options.children }),
      options: normalizedOptions,
      component,
      pluginId: pluginIdOf(this.ctx),
      sequence: ++this._sequence,
    };
    const effect = this.ctx.effect(() => {
      const list = this._entries.get(name) ?? [];
      list.push(entry);
      this._entries.set(name, list);
      this._notifySlot(name);
      return () => {
        const current = this._entries.get(name);
        if (current === undefined) return;
        const next = current.filter((candidate) => candidate !== entry);
        if (next.length === 0) this._entries.delete(name);
        else this._entries.set(name, next);
        this._notifySlot(name);
      };
    }, `slots.register(${name})`);
    return effect as unknown as () => Promise<void>;
  }

  /**
   * Runs the callback for each declaration lifetime. OpenSAC keeps the slots
   * it owns live for the page lifetime, and accepts unknown dsh slots so a
   * plugin's unrelated registrations do not fail activation; the shell simply
   * renders only the slots it owns.
   */
  inject(name: string, callback: () => unknown): () => Promise<void> {
    if (typeof name !== "string" || name.trim() === "") {
      throw new TypeError("slots.inject requires a slot name");
    }
    return this.ctx.effect(() => {
      const cleanups = collectDisposables(callback());
      return () => {
        for (const cleanup of cleanups.reverse()) cleanup();
      };
    }, `slots.inject(${name})`) as unknown as () => Promise<void>;
  }

  /** Registered entries for one slot, in order (dsh entry shape included). */
  entries(name: string): DshSlotEntry[] {
    return sortEntries(this._entries.get(name) ?? []);
  }

  /** Alias used by newer dsh slot consumers (`entriesOfSlot`). */
  entriesOfSlot(name: string): DshSlotEntry[] {
    return this.entries(name);
  }

  /** No-op factory registry hook for dsh plugins that probe it. */
  factoryOf(_name: string): undefined {
    return undefined;
  }

  /** No-op factory subscription hook for dsh plugins that probe it. */
  subscribeFactory(_name: string, _listener: () => void): () => void {
    return () => {};
  }

  /** Every slot name that currently has at least one entry. */
  names(): string[] {
    return [...this._entries.keys()].sort();
  }

  /**
   * Subscribes to one slot's changes (dsh signature) or to every registry
   * change when called with a plain listener (the shell's internal hook).
   */
  subscribe(
    nameOrListener: string | (() => void),
    maybeListener?: () => void,
  ): () => void {
    if (typeof nameOrListener === "string") {
      const listener = maybeListener;
      if (listener === undefined) return () => {};
      let set = this._slotListeners.get(nameOrListener);
      if (set === undefined) {
        set = new Set();
        this._slotListeners.set(nameOrListener, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) this._slotListeners.delete(nameOrListener);
      };
    }
    const listener = nameOrListener;
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _notifySlot(name: string): void {
    const listeners = this._slotListeners.get(name);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A listener failure must not break the plugin registry.
        }
      }
    }
    this._notify();
  }

  _notify(): void {
    for (const listener of [...this._listeners]) {
      try {
        listener();
      } catch {
        // A listener failure must not break the plugin registry.
      }
    }
  }
}

/** Nested dictionary registered under one locale namespace. */
export type DshLocaleDictionary = Record<string, unknown>;

/** Browser-side `ctx.locale` service (register/bind dictionaries). */
export class DshLocaleService extends Service {
  readonly _dictionaries = new Map<
    string,
    Record<string, DshLocaleDictionary>
  >();
  readonly _listeners = new Set<() => void>();
  readonly _snapshot = { active: preferredLanguageTag() };
  readonly _languages: Array<{ id: string; label: string; fallback?: string }> =
    [
      { id: "en", label: "English" },
      { id: "zh", label: "中文" },
    ];

  constructor(ctx: Context) {
    super(ctx, "locale");
  }

  /** Current locale snapshot (`{ active }`), matching dsh client consumers. */
  getSnapshot(): { active: string } {
    return this._snapshot;
  }

  /** Subscribes to locale changes; the browser locale is static for now. */
  subscribe(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  register(
    namespace: string,
    dictionaries: Record<string, DshLocaleDictionary>,
  ): () => void {
    const ns = namespace.trim();
    if (ns === "") throw new TypeError("locale.register requires a namespace");
    return this.ctx.effect(() => {
      this._dictionaries.set(ns, dictionaries);
      return () => {
        if (this._dictionaries.get(ns) === dictionaries) {
          this._dictionaries.delete(ns);
        }
      };
    }) as unknown as () => void;
  }

  addLanguage(language: {
    id: string;
    label: string;
    fallback?: string;
  }): void {
    if (!this._languages.some((entry) => entry.id === language.id)) {
      this._languages.push(language);
    }
  }

  /** Returns a translator bound to one namespace. */
  bind(
    namespace: string,
  ): (key: string, params?: Record<string, unknown>) => string {
    return (key: string, params?: Record<string, unknown>) =>
      this.translate(namespace, key, params);
  }

  translate(
    namespace: string,
    key: string,
    params?: Record<string, unknown>,
  ): string {
    const dictionaries = this._dictionaries.get(namespace);
    if (dictionaries === undefined) return key;
    const language = preferredLanguage();
    const table =
      dictionaries[language] ??
      dictionaries[language.split("-")[0] ?? ""] ??
      dictionaries["en"] ??
      Object.values(dictionaries)[0];
    const value = table === undefined ? undefined : lookupKey(table, key);
    if (typeof value !== "string" || value === "") return key;
    return interpolate(value, params);
  }
}

/** Browser-local `ctx.settingsScope` mirror for plugin settings cards. */
export class DshSettingsScopeService extends Service {
  readonly _listeners = new Set<() => void>();

  constructor(ctx: Context) {
    super(ctx, "settingsScope");
  }

  describe(): string[] {
    return this._namespaces();
  }

  bind(options: { namespace: string }): Record<string, unknown> {
    const namespace = (options?.namespace ?? "").trim();
    if (namespace === "") {
      throw new TypeError("settingsScope.bind requires a namespace");
    }
    const service = this;
    const read = () => readLocalNamespace(namespace);
    return {
      namespace,
      get value() {
        return read().value;
      },
      get base() {
        return {};
      },
      get user() {
        return read().value;
      },
      get revision() {
        return read().revision;
      },
      snapshot() {
        const data = read();
        return {
          namespace,
          value: data.value,
          base: {},
          user: data.value,
          revision: data.revision,
        };
      },
      async set(field: string, value: unknown) {
        writeLocalNamespace(namespace, { ...read().value, [field]: value });
        service._notify();
      },
      async unset(field: string) {
        const next = { ...read().value };
        delete next[field];
        writeLocalNamespace(namespace, next);
        service._notify();
      },
      subscribe(listener: () => void) {
        service._listeners.add(listener);
        return () => service._listeners.delete(listener);
      },
    };
  }

  _namespaces(): string[] {
    const out: string[] = [];
    try {
      const storage = globalThis.localStorage;
      if (storage === undefined) return out;
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key !== null && key.startsWith(LOCAL_PLUGIN_SETTINGS_PREFIX)) {
          out.push(key.slice(LOCAL_PLUGIN_SETTINGS_PREFIX.length));
        }
      }
    } catch {
      // Storage refusal is an availability problem, not a crash.
    }
    return out.sort();
  }

  _notify(): void {
    for (const listener of this._listeners) {
      try {
        listener();
      } catch {
        // Ignore listener failures.
      }
    }
  }
}

const LOCAL_PLUGIN_SETTINGS_PREFIX = "opensac.dsh-plugin-settings.";

/** Browser theme snapshot exposed through the dsh `ctx.theme` compatibility service. */
export interface DshThemeSnapshot {
  preference: string;
  mode: "light" | "dark";
  dark: boolean;
  themes: Array<{ id: string; label: string; colorScheme: string }>;
}

/** One loading/compatibility outcome projected by the WebUI plugin host. */
export interface DshClientPluginStatus {
  readonly id: string;
  readonly packageName: string;
  /** Whether this entry was compiled into the WebUI or loaded as a package. */
  readonly source?: "builtin" | "package";
  /** Human summary for compiled-in WebUI plugins. */
  readonly description?: string;
  readonly state: "active" | "pending" | "failed" | "skipped";
  readonly reason: string;
  readonly missingServices: string[];
  readonly modules: string[];
}

/** A lazy-CJS module-loader registration captured from a dsh client bundle. */
export interface LazyCjsRegistration {
  id: string;
  factory: (require: (specifier: string) => unknown) => unknown;
}

/** The module target `window.__ModuleLoader__` is installed on. */
export interface DshModuleWindow {
  __ModuleLoader__?: {
    load(registration: LazyCjsRegistration): void;
  };
}

/**
 * The lazy-CJS module table dsh client bundles expect. Built-in baseline
 * modules are always available; package bundles register their factory through
 * `window.__ModuleLoader__.load` and materialize on first `require`.
 */
export class LazyCjsModuleTable {
  readonly #modules = new Map<string, unknown>();
  readonly #factories = new Map<string, LazyCjsRegistration>();
  readonly #cache = new Map<string, unknown>();
  #observed: string[] = [];

  constructor(modules: Record<string, unknown> = defaultDshModules()) {
    for (const [specifier, value] of Object.entries(modules)) {
      this.#modules.set(specifier, value);
    }
  }

  /** Evaluates one bundle just far enough to capture its factory registration. */
  registerBundle(code: string, target?: DshModuleWindow): LazyCjsRegistration {
    let registered: LazyCjsRegistration | undefined;
    const loader = {
      load: (registration: LazyCjsRegistration) => {
        if (
          registration === null ||
          typeof registration !== "object" ||
          typeof registration.id !== "string" ||
          registration.id === "" ||
          typeof registration.factory !== "function"
        ) {
          throw new TypeError(
            "window.__ModuleLoader__.load expects { id, factory }",
          );
        }
        registered = registration;
        this.#factories.set(registration.id, registration);
        this.#factories.set(`${registration.id}/client`, registration);
      },
    };
    const host: DshModuleWindow =
      target ??
      (typeof window === "undefined"
        ? {}
        : (window as unknown as DshModuleWindow));
    const previous = host.__ModuleLoader__;
    host.__ModuleLoader__ = loader;
    try {
      // The dsh bundle contract is a classic script, not ESM: it only calls
      // `window.__ModuleLoader__.load` at top level.
      const execute = new Function("window", code);
      execute(host);
    } finally {
      if (previous === undefined) delete host.__ModuleLoader__;
      else host.__ModuleLoader__ = previous;
    }
    if (registered === undefined) {
      throw new Error(
        "bundle did not call window.__ModuleLoader__.load({ id, factory })",
      );
    }
    return registered;
  }

  /** Whether a module or registered package bundle can be resolved. */
  has(specifier: string): boolean {
    return (
      this.#modules.has(specifier) ||
      this.#resolveFactory(specifier) !== undefined
    );
  }

  /** Synchronous `require` handed to a bundle factory. */
  require(specifier: string): unknown {
    this.#observed.push(specifier);
    if (this.#modules.has(specifier)) return this.#modules.get(specifier);
    if (this.#cache.has(specifier)) return this.#cache.get(specifier);
    const factory = this.#resolveFactory(specifier);
    if (factory === undefined) {
      throw new Error(
        `dsh client module ${JSON.stringify(specifier)} is not available in the OpenSAC WebUI module table`,
      );
    }
    // Cache a placeholder before running the factory so a cyclic require gets
    // the partial module instead of recursing without bound.
    const placeholder: Record<string, unknown> = {};
    const keys = [specifier, factory.id, `${factory.id}/client`];
    for (const key of keys) this.#cache.set(key, placeholder);
    try {
      const exports = factory.factory((next) => this.require(next));
      for (const key of keys) this.#cache.set(key, exports);
      return exports;
    } catch (error) {
      for (const key of keys) this.#cache.delete(key);
      throw error;
    }
  }

  /** Modules observed through `require` (diagnostics). */
  observedModules(): string[] {
    return [...new Set(this.#observed)].sort();
  }

  #resolveFactory(specifier: string): LazyCjsRegistration | undefined {
    const direct = this.#factories.get(specifier);
    if (direct !== undefined) return direct;
    if (specifier.endsWith("/client")) {
      return this.#factories.get(specifier.slice(0, -"/client".length));
    }
    return this.#factories.get(`${specifier}/client`);
  }
}

/** The Cordis-backed browser context and slot registry for dsh client plugins. */
export class DshPluginRuntime {
  readonly #transport: DshPluginTransport;
  readonly #target: DshModuleWindow | undefined;
  readonly #builtins: readonly BuiltinWebuiPlugin[];
  readonly #builtinDescriptors = new Map<string, BuiltinWebuiPlugin>();
  readonly #builtinStatuses = new Map<string, DshClientPluginStatus>();
  readonly #builtinFibers = new Map<string, { dispose(): Promise<void> }>();
  readonly #disabledBuiltins = new Set<string>();
  #packageStatuses: DshClientPluginStatus[] = [];
  #sessionSelector: ((sessionId: string) => void) | undefined;
  readonly #root: Context;
  readonly #slots: DshSlotsService;
  readonly #locale: DshLocaleService;
  readonly #modules: LazyCjsModuleTable;
  readonly #listeners = new Set<() => void>();
  readonly #hostListeners = new Set<() => void>();
  readonly #packageFibers = new Map<string, { dispose(): Promise<void> }>();
  readonly #slotCache = new Map<string, DshSlotEntry[]>();
  #statusCache: DshClientPluginStatus[] | undefined;
  #themeObserver: MutationObserver | undefined;
  #panelSnapshot = { activePanelId: "" };
  #hostState: WebuiHostState;
  #loaded = false;
  #loading: Promise<void> | undefined;

  constructor(options: {
    transport: DshPluginTransport;
    target?: DshModuleWindow;
    modules?: Record<string, unknown>;
    /** Compiled-in WebUI plugins loaded before any package plugin. */
    builtins?: readonly BuiltinWebuiPlugin[];
    /** Initial active-session/workspace facts. */
    hostState?: Partial<WebuiHostState>;
    /** Shell-owned session selector for plugin-initiated forks. */
    selectSession?: (sessionId: string) => void;
  }) {
    this.#transport = options.transport;
    this.#target = options.target;
    this.#builtins = options.builtins ?? [];
    for (const descriptor of this.#builtins) {
      this.#builtinDescriptors.set(descriptor.id, descriptor);
    }
    for (const id of readDisabledBuiltins()) {
      if (this.#builtinDescriptors.has(id)) this.#disabledBuiltins.add(id);
    }
    this.#sessionSelector = options.selectSession;
    this.#hostState = {
      activeSessionId: (options.hostState?.activeSessionId ?? "").trim(),
      workDir: (options.hostState?.workDir ?? "").trim(),
    };
    this.#modules = new LazyCjsModuleTable(
      options.modules ?? defaultDshModules(),
    );
    this.#root = new Context();
    this.#slots = new DshSlotsService(this.#root);
    this.#locale = new DshLocaleService(this.#root);
    new DshSettingsScopeService(this.#root);
    this.#provideAuxServices();
    this.#slots.subscribe(() => this.#notify());
  }

  /** Slots service (exposed for the shell's slot renderer). */
  get slots(): DshSlotsService {
    return this.#slots;
  }

  /** Locale service (exposed for bind/t in slot components). */
  get locale(): DshLocaleService {
    return this.#locale;
  }

  /** Current active-session/workspace snapshot for compiled-in plugins. */
  hostState(): WebuiHostState {
    return this.#hostState;
  }

  /** Updates the shell-owned host facts plugins read. */
  setHostContext(patch: Partial<WebuiHostState>): void {
    const next: WebuiHostState = {
      activeSessionId:
        patch.activeSessionId === undefined
          ? this.#hostState.activeSessionId
          : patch.activeSessionId.trim(),
      workDir:
        patch.workDir === undefined
          ? this.#hostState.workDir
          : patch.workDir.trim(),
    };
    if (
      next.activeSessionId === this.#hostState.activeSessionId &&
      next.workDir === this.#hostState.workDir
    ) {
      return;
    }
    this.#hostState = next;
    for (const listener of [...this.#hostListeners]) {
      try {
        listener();
      } catch {
        // Isolate plugin subscriber failures.
      }
    }
  }

  /** Installs the shell callback used by plugin-initiated session forks. */
  setSessionSelector(
    selector: ((sessionId: string) => void) | undefined,
  ): void {
    this.#sessionSelector = selector;
  }

  /** Currently selected dsh `main` panel id, or empty for the conversation. */
  activePanelId(): string {
    return this.#panelSnapshot.activePanelId;
  }

  /** Stable layout panel snapshot for the dsh `ctx.layout` service. */
  panelSnapshot(): { activePanelId: string } {
    return this.#panelSnapshot;
  }

  /** Selects a dsh `main` panel (or clears with null/empty). */
  selectPanel(id: string | null): void {
    const next = (id ?? "").trim();
    if (next === this.#panelSnapshot.activePanelId) return;
    this.#panelSnapshot = { activePanelId: next };
    this.#notify();
  }

  /** Loads every trusted, compatible dsh WebUI client plugin once. */
  async load(): Promise<void> {
    if (this.#loaded) return;
    if (this.#loading !== undefined) return await this.#loading;
    this.#loading = this.#load();
    try {
      await this.#loading;
    } finally {
      this.#loading = undefined;
    }
  }

  async #load(): Promise<void> {
    await this.#loadBuiltins();
    this.#loaded = true;
    await this.#loadPackages();
  }

  /**
   * Disposes loaded third-party WebUI client plugins and re-reads the Core's
   * package projection. Used after a package is enabled or disabled in
   * Settings so the browser half follows the Core's settings declaration.
   */
  async reloadPackages(): Promise<void> {
    if (!this.#loaded) {
      await this.load();
      return;
    }
    for (const fiber of [...this.#packageFibers.values()].reverse()) {
      try {
        await fiber.dispose();
      } catch {
        // Reloading is best-effort per plugin; the new projection is authoritative.
      }
    }
    this.#packageFibers.clear();
    await this.#loadPackages();
  }

  /** Loads the Core's third-party WebUI client plugin projections. */
  async #loadPackages(): Promise<void> {
    let entries: CorePluginEntry[];
    try {
      entries = await this.#transport.plugins();
    } catch {
      this.#packageStatuses = [];
      this.#notify();
      return;
    }
    const statuses: DshClientPluginStatus[] = [];
    for (const entry of entries) {
      if (entry.webuiClient === undefined || !entry.webuiClient.declared) {
        continue;
      }
      const base = {
        id: entry.id,
        packageName: entry.id,
        source: "package" as const,
      };
      if (!entry.trusted) {
        statuses.push({
          ...base,
          state: "skipped",
          reason: "plugin is not trusted",
          missingServices: [],
          modules: [],
        });
        continue;
      }
      if (!entry.enabled) {
        statuses.push({
          ...base,
          state: "skipped",
          reason: "plugin is disabled",
          missingServices: [],
          modules: [],
        });
        continue;
      }
      if (!entry.webuiClient.available) {
        statuses.push({
          ...base,
          state: "failed",
          reason:
            entry.webuiClient.reason || "dsh.client bundle is unavailable",
          missingServices: [],
          modules: [],
        });
        continue;
      }
      statuses.push(await this.#loadOne(entry));
    }
    this.#packageStatuses = statuses;
    this.#notify();
  }

  /** Mounts the compiled-in WebUI plugins as ordinary Cordis fibers. */
  async #loadBuiltins(): Promise<void> {
    for (const descriptor of this.#builtins) {
      if (this.#disabledBuiltins.has(descriptor.id)) {
        this.#builtinStatuses.set(descriptor.id, {
          id: descriptor.id,
          packageName: descriptor.name,
          source: "builtin",
          description: descriptor.description,
          state: "skipped",
          reason: "disabled in WebUI plugin settings",
          missingServices: [],
          modules: [],
        });
        continue;
      }
      await this.#mountBuiltin(descriptor);
    }
  }

  #builtinBase(descriptor: BuiltinWebuiPlugin): DshClientPluginStatus {
    return {
      id: descriptor.id,
      packageName: descriptor.name,
      source: "builtin",
      description: descriptor.description,
      state: "active",
      reason: "",
      missingServices: [],
      modules: [],
    };
  }

  async #mountBuiltin(descriptor: BuiltinWebuiPlugin): Promise<void> {
    const base = this.#builtinBase(descriptor);
    let applyError: unknown;
    try {
      const component = builtinWebuiCordisPlugin(descriptor);
      const plugin = {
        name: descriptor.id,
        inject: component.inject,
        apply(ctx: Context, config: unknown) {
          try {
            return component.apply(ctx, config);
          } catch (error) {
            applyError = error;
            throw error;
          }
        },
      };
      const fiber = this.#root.plugin(plugin as never, {} as never);
      this.#builtinFibers.set(descriptor.id, fiber);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const state = fiberStateName(Number((fiber as { state?: number }).state));
      if (state === "pending") {
        const missing = missingServices(
          this.#root,
          fiber as { inject?: Record<string, unknown> },
        );
        this.#builtinStatuses.set(descriptor.id, {
          ...base,
          state: "pending",
          reason:
            missing.length > 0
              ? `waiting for client services: ${missing.join(", ")}`
              : "waiting for plugin dependencies",
          missingServices: missing,
        });
        return;
      }
      if (state === "failed") {
        this.#builtinStatuses.set(descriptor.id, {
          ...base,
          state: "failed",
          reason:
            applyError === undefined
              ? "WebUI plugin apply failed"
              : errorText(applyError),
        });
        return;
      }
      this.#builtinStatuses.set(descriptor.id, { ...base, state: "active" });
    } catch (error) {
      this.#builtinStatuses.set(descriptor.id, {
        ...base,
        state: "failed",
        reason: errorText(error),
      });
    }
  }

  /** Reports whether a compiled-in WebUI plugin is currently enabled. */
  isBuiltinEnabled(id: string): boolean {
    return !this.#disabledBuiltins.has(id);
  }

  /**
   * Enables or disables one compiled-in WebUI plugin. The choice is a WebUI
   * display preference persisted in localStorage; disabling disposes the
   * plugin fiber so its slots disappear immediately, enabling remounts it.
   */
  async setBuiltinEnabled(id: string, enabled: boolean): Promise<void> {
    const descriptor = this.#builtinDescriptors.get(id);
    if (descriptor === undefined) {
      throw new Error(`unknown built-in WebUI plugin ${JSON.stringify(id)}`);
    }
    if (!this.#loaded) await this.load();
    if (enabled) {
      this.#disabledBuiltins.delete(id);
      writeDisabledBuiltins(this.#disabledBuiltins);
      if (
        this.#builtinStatuses.get(id)?.state === "skipped" ||
        !this.#builtinFibers.has(id)
      ) {
        await this.#mountBuiltin(descriptor);
      } else {
        this.#builtinStatuses.set(id, { ...this.#builtinBase(descriptor) });
      }
      this.#notify();
      return;
    }
    this.#disabledBuiltins.add(id);
    writeDisabledBuiltins(this.#disabledBuiltins);
    const fiber = this.#builtinFibers.get(id);
    if (fiber !== undefined) {
      this.#builtinFibers.delete(id);
      try {
        await fiber.dispose();
      } catch {
        // Disposal is best-effort while removing a built-in.
      }
    }
    this.#builtinStatuses.set(id, {
      ...this.#builtinBase(descriptor),
      state: "skipped",
      reason: "disabled in WebUI plugin settings",
    });
    // If the disabled plugin owned the open main panel, return to the
    // conversation instead of leaving an orphaned active panel id behind.
    const activePanel = this.#panelSnapshot.activePanelId;
    if (
      activePanel !== "" &&
      !this.#slots
        .entries("sidebar.panellist")
        .some((entry) => (entry.id ?? entry.key ?? "") === activePanel)
    ) {
      this.#panelSnapshot = { activePanelId: "" };
    }
    this.#notify();
  }

  async #loadOne(entry: CorePluginEntry): Promise<DshClientPluginStatus> {
    const base = {
      id: entry.id,
      packageName: entry.id,
      source: "package" as const,
      missingServices: [],
      modules: [],
    };
    let bundle: CoreWebuiPluginBundle;
    try {
      bundle = await this.#transport.pluginBundle(entry.id);
    } catch (error) {
      return {
        ...base,
        state: "failed",
        reason: errorText(error),
      };
    }
    const packageName =
      typeof bundle.packageName === "string" && bundle.packageName !== ""
        ? bundle.packageName
        : entry.id;
    try {
      const registration = this.#modules.registerBundle(
        bundle.code,
        this.#target,
      );
      if (packageName !== "" && registration.id !== packageName) {
        return {
          ...base,
          packageName,
          state: "failed",
          reason: `lazy-CJS bundle id ${JSON.stringify(registration.id)} does not match package name ${JSON.stringify(packageName)}`,
          modules: this.#modules.observedModules(),
        };
      }
      const exports = this.#modules.require(packageName);
      const candidate = pluginExports(exports);
      if (candidate === undefined) {
        return {
          ...base,
          packageName,
          state: "failed",
          reason: "client bundle does not export a Cordis plugin apply()",
          modules: this.#modules.observedModules(),
        };
      }
      let applyError: unknown;
      const apply = candidate.apply;
      const plugin = {
        name: entry.id,
        ...(candidate.inject === undefined ? {} : { inject: candidate.inject }),
        apply(ctx: Context, config: unknown) {
          try {
            return apply.call(candidate, ctx, config);
          } catch (error) {
            applyError = error;
            throw error;
          }
        },
      };
      const fiber = this.#root.plugin(plugin as never, {} as never);
      this.#packageFibers.set(entry.id, fiber);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const state = fiberStateName(Number((fiber as { state?: number }).state));
      if (state === "pending") {
        const missing = missingServices(
          this.#root,
          fiber as { inject?: Record<string, unknown> },
        );
        return {
          ...base,
          packageName,
          state: "pending",
          reason:
            missing.length > 0
              ? `waiting for client services: ${missing.join(", ")}`
              : "waiting for plugin dependencies",
          missingServices: missing,
          modules: this.#modules.observedModules(),
        };
      }
      if (state === "failed") {
        return {
          ...base,
          packageName,
          state: "failed",
          reason:
            applyError === undefined
              ? "client plugin apply failed"
              : errorText(applyError),
          modules: this.#modules.observedModules(),
        };
      }
      if (state === "loading") {
        return {
          ...base,
          packageName,
          state: "pending",
          reason: "client plugin is still loading",
          missingServices: [],
          modules: this.#modules.observedModules(),
        };
      }
      return {
        ...base,
        packageName,
        state: "active",
        reason: "",
        modules: this.#modules.observedModules(),
      };
    } catch (error) {
      return {
        ...base,
        packageName,
        state: "failed",
        reason: errorText(error),
        modules: this.#modules.observedModules(),
      };
    }
  }

  /** Latest plugin status projection. */
  statuses(): DshClientPluginStatus[] {
    if (this.#statusCache !== undefined) return this.#statusCache;
    const builtins = this.#builtins.map((descriptor) => {
      const status = this.#builtinStatuses.get(descriptor.id);
      if (status !== undefined) return status;
      return {
        ...this.#builtinBase(descriptor),
        state: "skipped" as const,
        reason: "not loaded",
      };
    });
    this.#statusCache = [...builtins, ...this.#packageStatuses];
    return this.#statusCache;
  }

  /** Registered entries for one slot (stable snapshot per revision). */
  slotEntries(name: string): DshSlotEntry[] {
    const cached = this.#slotCache.get(name);
    if (cached !== undefined) return cached;
    const entries = this.#slots.entries(name);
    this.#slotCache.set(name, entries);
    return entries;
  }

  /** Subscribes to slot and status changes; returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Subscribes to one slot's entries without coupling every slot together. */
  subscribeSlot(name: string, listener: () => void): () => void {
    return this.#slots.subscribe(name, () => {
      this.#slotCache.delete(name);
      listener();
    });
  }

  /** Disposes every mounted client plugin fiber. */
  async dispose(): Promise<void> {
    this.#themeObserver?.disconnect();
    this.#themeObserver = undefined;
    for (const fiber of this.#builtinFibers.values()) {
      try {
        await fiber.dispose();
      } catch {
        // Disposal is best-effort at page teardown.
      }
    }
    this.#builtinFibers.clear();
    for (const fiber of [...this.#packageFibers.values()].reverse()) {
      try {
        await fiber.dispose();
      } catch {
        // Disposal is best-effort at page teardown.
      }
    }
    this.#packageFibers.clear();
  }

  #notify(): void {
    this.#slotCache.clear();
    this.#statusCache = undefined;
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  #provideAuxServices(): void {
    const root = this.#root;
    const currentDark = (): boolean =>
      typeof document !== "undefined" &&
      document.body?.hasAttribute("data-ds-dark-theme") === true;
    const buildThemeSnapshot = (): DshThemeSnapshot => {
      const dark = currentDark();
      const appearanceId =
        typeof document === "undefined"
          ? ""
          : (document.body?.getAttribute("data-opensac-appearance") ?? "");
      return {
        preference:
          appearanceId !== "" ? appearanceId : dark ? "dark" : "light",
        mode: dark ? "dark" : "light",
        dark,
        themes: [
          { id: "light", label: "Light", colorScheme: "light" },
          { id: "dark", label: "Dark", colorScheme: "dark" },
        ],
      };
    };
    let themeSnapshot = buildThemeSnapshot();
    const themeListeners = new Set<() => void>();
    const publishTheme = (): void => {
      const next = buildThemeSnapshot();
      if (JSON.stringify(next) === JSON.stringify(themeSnapshot)) return;
      themeSnapshot = next;
      for (const listener of [...themeListeners]) {
        try {
          listener();
        } catch {
          // Ignore listener failures.
        }
      }
      try {
        root.emit("theme/change" as never, themeSnapshot as never);
      } catch {
        // No listener is required.
      }
    };
    if (
      typeof MutationObserver !== "undefined" &&
      typeof document !== "undefined" &&
      document.body !== undefined &&
      document.body !== null
    ) {
      this.#themeObserver = new MutationObserver(publishTheme);
      this.#themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-ds-dark-theme", "data-opensac-appearance"],
      });
    }
    root.provide("theme", {
      get dark() {
        return currentDark();
      },
      get mode() {
        return currentDark() ? "dark" : "light";
      },
      getTheme(): DshThemeSnapshot {
        return themeSnapshot;
      },
      getSnapshot(): DshThemeSnapshot {
        return themeSnapshot;
      },
      subscribe(listener: () => void): () => void {
        themeListeners.add(listener);
        return () => {
          themeListeners.delete(listener);
        };
      },
    } as never);
    root.provide("connection", {
      get connected() {
        return true;
      },
      get state() {
        return "connected";
      },
      on() {
        return () => {};
      },
      reconnect() {
        return Promise.resolve();
      },
      rpc: {
        call: () =>
          Promise.reject(
            new Error(
              "dsh connection.rpc is not mapped to the OpenSAC Core protocol",
            ),
          ),
      },
    } as never);
    root.provide("remote", remoteProxy() as never);
    root.provide("resources", {
      register() {
        return () => {};
      },
      resolve() {
        return undefined;
      },
    } as never);
    const runtime = this;
    root.provide("layout", {
      get activePanelId() {
        return runtime.activePanelId();
      },
      selectPanel(id: string | null) {
        runtime.selectPanel(id);
      },
      panelInfo: {
        getSnapshot: () => runtime.panelSnapshot(),
        subscribe: (listener: () => void) => runtime.subscribe(listener),
      },
    } as never);
    root.provide("modules", {
      import: (specifier: string) => {
        try {
          return Promise.resolve(this.#modules.require(specifier));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      require: (specifier: string) => this.#modules.require(specifier),
    } as never);
    root.provide("opensacCore", {
      call: <T>(
        method: string,
        params?: Record<string, unknown>,
      ): Promise<T> => {
        const call = this.#transport.call;
        if (call === undefined) {
          return Promise.reject(
            new Error("Core management RPC is unavailable in this WebUI host"),
          );
        }
        return call<T>(method, params);
      },
      getState: () => this.#hostState,
      subscribe: (listener: () => void): (() => void) => {
        this.#hostListeners.add(listener);
        return () => {
          this.#hostListeners.delete(listener);
        };
      },
      selectSession: (sessionId: string): void => {
        this.#sessionSelector?.(sessionId);
      },
    } as WebuiCoreService as never);
  }
}

const DISABLED_BUILTINS_KEY = "opensac.webui.disabled-builtins";

function readDisabledBuiltins(): string[] {
  try {
    const storage = globalThis.localStorage;
    if (storage === undefined) return [];
    const raw = storage.getItem(DISABLED_BUILTINS_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function writeDisabledBuiltins(ids: ReadonlySet<string>): void {
  try {
    const storage = globalThis.localStorage;
    if (storage === undefined) return;
    if (ids.size === 0) storage.removeItem(DISABLED_BUILTINS_KEY);
    else
      storage.setItem(DISABLED_BUILTINS_KEY, JSON.stringify([...ids].sort()));
  } catch {
    // Local storage is optional; the in-memory choice still applies.
  }
}

function remoteProxy(): Record<string, unknown> {
  const methodProxy = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then") return undefined;
        return () =>
          Promise.reject(
            new Error(
              `dsh remote API ${String(property)} is not available in the OpenSAC WebUI`,
            ),
          );
      },
    },
  );
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "$on") return () => () => {};
        if (property === "$host") return {};
        if (property === "then") return undefined;
        return methodProxy;
      },
    },
  );
}

/** Applies `inject` from a slot entry when rendering it. */
export function slotEntryProps(
  runtime: DshPluginRuntime,
  entry: DshSlotEntry,
  ownerProps: Record<string, unknown>,
): Record<string, unknown> {
  let injected: Record<string, unknown> = emptyProps();
  if (entry.inject !== undefined) {
    try {
      const result = entry.inject();
      if (
        result !== null &&
        typeof result === "object" &&
        !Array.isArray(result)
      ) {
        injected = result as Record<string, unknown>;
      }
    } catch {
      injected = {};
    }
  }
  const t = runtime.locale.bind(entry.locale ?? "");
  return { ...ownerProps, ...injected, t };
}

function defaultDshModules(): Record<string, unknown> {
  const primitives = {
    ...ButtonModule,
    ...CheckboxModule,
    ...CodeFileIconModule,
    ...CodeToolbarModule,
    ...CommandTextModule,
    ...ConfigFieldModule,
    ...ConnectionIndicatorModule,
    ...DiffBlockModule,
    ...DisclosureRowModule,
    ...FileTypeIconModule,
    ...FoldToggleModule,
    ...HoverCardModule,
    ...HoverCardGroupModule,
    ...ImageLightboxModule,
    ...ImagePreviewModule,
    ...InlineEditorModule,
    ...InputModule,
    ...LinkIconModule,
    ...MenuModule,
    ...MenuGroupModule,
    ...MenuSurfaceModule,
    ...ModalModule,
    ...PathLabelModule,
    ...PillModule,
    ...ReadBlockModule,
    ...SearchBlockModule,
    ...SegmentedControlModule,
    ...SegmentedTabsModule,
    ...ShortcutKeysModule,
    ...SiteGlyphModule,
    ...StateDotModule,
    ...SwitchModule,
    ...TagModule,
    ...TerminalBlockModule,
    ...TextShimmerModule,
    ...ToastModule,
    ...TooltipModule,
    ...WebBlockModule,
    ...BrandWordmarkModule,
    ...FishLogoModule,
    ...IconsModule,
  };
  return {
    react: { ...React, default: React },
    "react/jsx-runtime": { ...ReactJsxRuntime, default: ReactJsxRuntime },
    "react/jsx-dev-runtime": { ...ReactJsxRuntime, default: ReactJsxRuntime },
    "react-dom": { ...ReactDOM, default: ReactDOM },
    "react-dom/client": { ...ReactDOMClient, default: ReactDOMClient },
    "@deepseek-ai/cordis": { ...Cordis, default: Cordis },
    clsx: { default: clsx, clsx },
    "@deepseek-ai/dsh-client-ui-primitives": primitives,
    "@deepseek-ai/dsh-client-ui-primitives/client": primitives,
    "@deepseek-ai/dsh-client-ui-primitives/icons": IconsModule,
    "@deepseek-ai/dsh-client-ui-primitives/markdown": MarkdownModule,
  };
}

function pluginExports(
  exports: unknown,
): { apply: (...args: unknown[]) => unknown; inject?: unknown } | undefined {
  if (exports === null || typeof exports !== "object") return undefined;
  const record = exports as Record<string, unknown>;
  const candidate =
    record["default"] !== null &&
    typeof record["default"] === "object" &&
    typeof (record["default"] as Record<string, unknown>)["apply"] ===
      "function"
      ? (record["default"] as Record<string, unknown>)
      : record;
  if (typeof candidate["apply"] !== "function") return undefined;
  return {
    apply: candidate["apply"] as (...args: unknown[]) => unknown,
    ...(candidate["inject"] === undefined
      ? {}
      : { inject: candidate["inject"] }),
  };
}

function fiberStateName(
  state: number,
): "pending" | "loading" | "active" | "failed" | "disposed" | "unloading" {
  switch (state) {
    case 0:
      return "pending";
    case 1:
      return "loading";
    case 2:
      return "active";
    case 3:
      return "failed";
    case 4:
      return "disposed";
    case 5:
      return "unloading";
    default:
      return "failed";
  }
}

function missingServices(
  root: Context,
  fiber: { inject?: Record<string, unknown> },
): string[] {
  const out: string[] = [];
  for (const name of Object.keys(fiber.inject ?? {})) {
    try {
      if (root.get(name, false) === undefined) out.push(name);
    } catch {
      out.push(name);
    }
  }
  return out.sort();
}

function inferSlotKind(
  options: DshSlotRegistrationOptions,
): "single" | "list" | "keyed" | "chain" {
  if (typeof options.select === "function") return "chain";
  if (typeof options.key === "string" && options.key !== "") return "keyed";
  if (typeof options.id === "string" && options.id !== "") return "list";
  return "single";
}

function slotKind(name: string): "single" | "list" | "keyed" | "chain" {
  if (
    name === "settings.plugin.item" ||
    name === "tool.call.toolview" ||
    name === "main"
  ) {
    return "keyed";
  }
  if (name === "conversation.composer") return "chain";
  if (
    name === "root" ||
    name === "sidebar" ||
    name === "details" ||
    name === "settings.trigger" ||
    name === "settings.header" ||
    name === "settings.close" ||
    name === "conversation" ||
    name === "conversation.composer.bar" ||
    name === "conversation.input" ||
    name === "conversation.input.attachments" ||
    name === "sidebar.brand.mark" ||
    name === "sidebar.brand.name" ||
    name === "sidebar.workspaces" ||
    name === "sidebar.settings"
  ) {
    return "single";
  }
  return "list";
}

function sortEntries(entries: DshSlotEntry[]): DshSlotEntry[] {
  return [...entries].sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order;
    if (left.priority !== right.priority) return left.priority - right.priority;
    return left.sequence - right.sequence;
  });
}

function pluginIdOf(ctx: Context): string {
  // Nested `ctx.inject(...)` callbacks create child fibers whose own runtime
  // has no plugin name; walk up to the owning plugin fiber so every slot a
  // package registers carries the same plugin id (this is what lets the shell
  // deduplicate a package's settings.plugin.item against its settings tab).
  let fiber = (
    ctx as unknown as {
      fiber?: {
        runtime?: { name?: string };
        parent?: { fiber?: unknown };
      };
    }
  ).fiber;
  const seen = new Set<unknown>();
  while (fiber !== undefined && fiber !== null && !seen.has(fiber)) {
    seen.add(fiber);
    const name = fiber.runtime?.name;
    if (typeof name === "string" && name !== "") return name;
    const parentFiber = fiber.parent?.fiber;
    fiber =
      parentFiber === fiber
        ? undefined
        : (parentFiber as typeof fiber | undefined);
  }
  return "dsh-plugin";
}

function collectDisposables(value: unknown): Array<() => void> {
  const out: Array<() => void> = [];
  const visit = (entry: unknown): void => {
    if (typeof entry === "function") {
      out.push(entry as () => void);
      return;
    }
    if (entry === null || entry === undefined) return;
    if (typeof entry === "object" && Symbol.iterator in entry) {
      for (const item of entry as Iterable<unknown>) visit(item);
    }
  };
  visit(value);
  return out;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function lookupKey(table: DshLocaleDictionary, key: string): unknown {
  const direct = table[key];
  if (direct !== undefined) return direct;
  let current: unknown = table;
  for (const part of key.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function interpolate(
  template: string,
  params: Record<string, unknown> | undefined,
): string {
  if (params === undefined) return template;
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

function preferredLanguageTag(): string {
  try {
    const language = globalThis.navigator?.language ?? "";
    if (typeof language === "string" && language !== "") return language;
  } catch {
    // navigator may be unavailable in tests.
  }
  return "en-US";
}

function preferredLanguage(): string {
  try {
    const language = globalThis.navigator?.language ?? "";
    if (typeof language === "string" && language !== "") {
      return language.toLowerCase();
    }
  } catch {
    // navigator may be unavailable in tests.
  }
  return "en";
}

function readLocalNamespace(namespace: string): {
  value: Record<string, unknown>;
  revision: number;
} {
  try {
    const raw = globalThis.localStorage?.getItem(
      `${LOCAL_PLUGIN_SETTINGS_PREFIX}${namespace}`,
    );
    if (raw === null || raw === undefined || raw === "") {
      return { value: {}, revision: 0 };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return { value: {}, revision: 0 };
    }
    return {
      value: parsed as Record<string, unknown>,
      revision: raw.length,
    };
  } catch {
    return { value: {}, revision: 0 };
  }
}

function writeLocalNamespace(
  namespace: string,
  value: Record<string, unknown>,
): void {
  try {
    globalThis.localStorage?.setItem(
      `${LOCAL_PLUGIN_SETTINGS_PREFIX}${namespace}`,
      JSON.stringify(value),
    );
  } catch {
    // Storage refusal leaves the in-memory view unchanged.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
