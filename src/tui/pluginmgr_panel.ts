// The /plugin manager: one framed popup in the mothx style (rounded wire frame,
// checkbox list, footer counter) for the Core-owned plugin inventory.
//
// The panel is a thin projection over the shared plugin management surface
// (TUIService.listPlugins / setPluginEnabled / installPlugin / removePlugin):
// built-in capabilities are read-only and marked as built-ins, package plugins
// can be toggled in one batch, installed from a local directory or npm spec,
// and removed with confirmation. It owns cursor, pending toggles, and input
// state only; it never imports a plugin package or writes trust/settings
// itself.

import { type TUIPluginView } from "./service.ts";
import { type KeyEvent } from "./keys.ts";
import type { Translator } from "./i18n.ts";
import { truncateDisplay } from "./formatters.ts";
import { clampWidth, frame, visibleRange } from "./dialog.ts";
import { ACCENT, BOLD, DIM, RESET } from "./theme.ts";

/** Max plugin rows shown at once (same windowing as the skill manager). */
export const PLUGIN_MGR_VISIBLE_ROWS = 12;

type Mode = "list" | "install" | "remove";

/**
 * The session surface the panel may read and mutate. Mirrors the skill manager
 * host style: async service calls plus render scheduling.
 */
export interface PluginMgrPanelHost {
  readonly translator: Translator;
  /** The Core-owned plugin inventory (built-ins plus discovered packages). */
  listPlugins(): Promise<TUIPluginView[]>;
  /** Persists one plugin enable/disable declaration. */
  setPluginEnabled(id: string, enabled: boolean): Promise<TUIPluginView[]>;
  /** Installs one local package directory or npm spec. */
  installPlugin?(source: string): Promise<{ installed: string }>;
  /** Removes one installed package and revokes its trust. */
  removePlugin?(id: string): Promise<{ removed: string }>;
  /** Reports whether a foreground run became active after the panel opened. */
  isBusy?(): boolean;
  /** Reports a settled message to the transcript when the panel closes. */
  settle(message: string, error?: boolean): void;
  requestRender(): void;
}

function clonePlugin(entry: TUIPluginView): TUIPluginView {
  return {
    ...entry,
    contributes: [...entry.contributes],
    hooks: [...entry.hooks],
  };
}

function isBuiltinPlugin(plugin: TUIPluginView): boolean {
  return plugin.source === "builtin" || plugin.id.startsWith("builtin:");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Panel state machine. Owned by the session; keys route through handleKey. */
export class PluginMgrPanel {
  #host: PluginMgrPanelHost;
  #dialog: { close(): void };
  #items: TUIPluginView[] = [];
  /** Pending enablement for package plugins, seeded from the loaded inventory. */
  #selected = new Set<string>();
  #cursor = 0;
  #message = "";
  #error = "";
  #loading = true;
  #applying = false;
  #closed = false;
  #mode: Mode = "list";
  #inputValue = "";
  #removeID = "";

  constructor(host: PluginMgrPanelHost, dialog: { close(): void }) {
    this.#host = host;
    this.#dialog = dialog;
    void this.#init();
  }

  async #init(): Promise<void> {
    try {
      const items = await this.#host.listPlugins();
      if (this.#closed) return;
      if (items.length === 0) {
        this.close(this.#host.translator.text("pluginmgr.empty"));
        return;
      }
      this.#applyItems(items);
    } catch (err) {
      if (this.#closed) return;
      this.close(errorMessage(err), true);
      return;
    }
    this.#loading = false;
    this.#host.requestRender();
  }

  #applyItems(items: TUIPluginView[]): void {
    this.#items = items.map(clonePlugin);
    this.#selected.clear();
    for (const item of this.#items) {
      if (!isBuiltinPlugin(item) && item.enabled) this.#selected.add(item.id);
    }
    if (this.#cursor >= this.#items.length) {
      this.#cursor = Math.max(0, this.#items.length - 1);
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The selected row index (clamped, no wraparound). */
  get cursor(): number {
    return this.#cursor;
  }

  get items(): TUIPluginView[] {
    return this.#items;
  }

  get message(): string {
    return this.#message;
  }

  get error(): string {
    return this.#error;
  }

  /** Closes the panel; `message` (when set) settles to the transcript. */
  close(message = "", error = false): void {
    if (this.#closed) return;
    this.#closed = true;
    if (message !== "") this.#host.settle(message, error);
    this.#dialog.close();
  }

  /** Applies one key event. Returns true when the panel consumed it. */
  handleKey(ev: KeyEvent): boolean {
    if (this.#closed) return false;
    if (this.#mode === "install") {
      this.#handleInstallInput(ev);
      return true;
    }
    if (this.#mode === "remove") {
      this.#handleRemoveConfirm(ev);
      return true;
    }
    if (ev.type === "text") {
      switch (ev.text) {
        case "q":
          this.close();
          return true;
        case "j":
          this.#move(1);
          return true;
        case "k":
          this.#move(-1);
          return true;
        case " ":
          this.#toggleCurrent();
          return true;
        case "i":
          this.#beginInstall();
          return true;
        case "d":
          this.#beginRemove();
          return true;
        case "r":
          void this.#reload();
          return true;
        default:
          return false;
      }
    }
    switch (ev.name) {
      case "escape":
        this.close();
        return true;
      case "up":
        this.#move(-1);
        return true;
      case "down":
        this.#move(1);
        return true;
      case "space":
        this.#toggleCurrent();
        return true;
      case "enter":
        void this.#apply();
        return true;
      case "delete":
        this.#beginRemove();
        return true;
      default:
        return false;
    }
  }

  #move(delta: number): void {
    if (this.#loading || this.#items.length === 0) return;
    const next = this.#cursor + delta;
    if (next < 0 || next >= this.#items.length) return;
    this.#cursor = next;
    this.#host.requestRender();
  }

  #toggleCurrent(): void {
    if (this.#loading || this.#applying) return;
    const plugin = this.#items[this.#cursor];
    if (plugin === undefined) return;
    if (isBuiltinPlugin(plugin)) {
      this.#message = this.#host.translator.text("pluginmgr.locked", plugin.id);
      this.#error = "";
      this.#host.requestRender();
      return;
    }
    if (this.#selected.has(plugin.id)) this.#selected.delete(plugin.id);
    else this.#selected.add(plugin.id);
    this.#message = "";
    this.#error = "";
    this.#host.requestRender();
  }

  /**
   * Diffs the pending selection against the loaded inventory and persists the
   * changed declarations in one pass, then closes with a summary line.
   */
  async #apply(): Promise<void> {
    if (this.#loading || this.#applying) return;
    const tr = this.#host.translator;
    if (this.#host.isBusy?.() === true) {
      this.#message = tr.text("pluginmgr.busy");
      this.#host.requestRender();
      return;
    }
    const enabled: string[] = [];
    const disabled: string[] = [];
    for (const item of this.#items) {
      if (isBuiltinPlugin(item)) continue;
      const want = this.#selected.has(item.id);
      if (want === item.enabled) continue;
      (want ? enabled : disabled).push(item.id);
    }
    if (enabled.length === 0 && disabled.length === 0) {
      this.close(tr.text("pluginmgr.no_change"));
      return;
    }
    this.#applying = true;
    try {
      for (const id of enabled) {
        await this.#host.setPluginEnabled(id, true);
      }
      for (const id of disabled) {
        await this.#host.setPluginEnabled(id, false);
      }
    } catch (err) {
      this.#applying = false;
      if (this.#closed) return;
      this.#message = tr.text("pluginmgr.failed", errorMessage(err));
      this.#host.requestRender();
      return;
    }
    this.#applying = false;
    if (this.#closed) return;
    let message: string;
    if (enabled.length > 0 && disabled.length > 0) {
      message = tr.text(
        "pluginmgr.applied_both",
        enabled.join(", "),
        disabled.join(", "),
      );
    } else if (enabled.length > 0) {
      message = tr.text("pluginmgr.applied_on", enabled.join(", "));
    } else {
      message = tr.text("pluginmgr.applied_off", disabled.join(", "));
    }
    this.close(message);
  }

  #beginInstall(): void {
    if (this.#applying) return;
    if (this.#host.installPlugin === undefined) {
      this.#message = this.#host.translator.text(
        "pluginmgr.install_unavailable",
      );
      this.#host.requestRender();
      return;
    }
    this.#mode = "install";
    this.#inputValue = "";
    this.#message = "";
    this.#error = "";
    this.#host.requestRender();
  }

  #beginRemove(): void {
    if (this.#applying || this.#loading) return;
    const plugin = this.#items[this.#cursor];
    if (plugin === undefined) return;
    if (isBuiltinPlugin(plugin)) {
      this.#message = this.#host.translator.text("pluginmgr.locked", plugin.id);
      this.#host.requestRender();
      return;
    }
    if (this.#host.removePlugin === undefined) {
      this.#message = this.#host.translator.text(
        "pluginmgr.remove_unavailable",
      );
      this.#host.requestRender();
      return;
    }
    this.#mode = "remove";
    this.#removeID = plugin.id;
    this.#message = "";
    this.#error = "";
    this.#host.requestRender();
  }

  #handleInstallInput(ev: KeyEvent): void {
    if (ev.type === "text") {
      this.#inputValue += ev.text;
      this.#host.requestRender();
      return;
    }
    if (ev.name === "backspace") {
      const chars = Array.from(this.#inputValue);
      chars.pop();
      this.#inputValue = chars.join("");
      this.#host.requestRender();
      return;
    }
    if (ev.name === "escape") {
      this.#mode = "list";
      this.#inputValue = "";
      this.#error = "";
      this.#host.requestRender();
      return;
    }
    if (ev.name === "enter") void this.#submitInstall();
  }

  async #submitInstall(): Promise<void> {
    if (this.#applying) return;
    const tr = this.#host.translator;
    const source = this.#inputValue.trim();
    if (source === "") {
      this.#error = tr.text("pluginmgr.install_required");
      this.#host.requestRender();
      return;
    }
    if (this.#host.installPlugin === undefined) return;
    this.#applying = true;
    this.#error = "";
    this.#host.requestRender();
    try {
      const result = await this.#host.installPlugin(source);
      if (this.#closed) return;
      this.#mode = "list";
      this.#inputValue = "";
      this.#message = tr.text("pluginmgr.installed", result.installed);
      await this.#reloadList();
    } catch (err) {
      this.#applying = false;
      if (this.#closed) return;
      this.#error = tr.text("pluginmgr.failed", errorMessage(err));
      this.#host.requestRender();
      return;
    }
    this.#applying = false;
    this.#host.requestRender();
  }

  #handleRemoveConfirm(ev: KeyEvent): void {
    if (ev.type === "text") {
      const lower = ev.text.toLowerCase();
      if (lower === "n") {
        this.#mode = "list";
        this.#removeID = "";
        this.#host.requestRender();
        return;
      }
      if (lower === "y") void this.#confirmRemove();
      return;
    }
    if (ev.name === "escape") {
      this.#mode = "list";
      this.#removeID = "";
      this.#host.requestRender();
    }
  }

  async #confirmRemove(): Promise<void> {
    if (this.#applying) return;
    const tr = this.#host.translator;
    const id = this.#removeID;
    if (id === "" || this.#host.removePlugin === undefined) return;
    this.#applying = true;
    this.#error = "";
    this.#host.requestRender();
    try {
      const result = await this.#host.removePlugin(id);
      if (this.#closed) return;
      this.#mode = "list";
      this.#removeID = "";
      this.#message = tr.text("pluginmgr.removed", result.removed);
      await this.#reloadList();
    } catch (err) {
      this.#applying = false;
      if (this.#closed) return;
      this.#mode = "list";
      this.#removeID = "";
      this.#error = tr.text("pluginmgr.failed", errorMessage(err));
      this.#host.requestRender();
      return;
    }
    this.#applying = false;
    this.#host.requestRender();
  }

  async #reload(): Promise<void> {
    if (this.#loading || this.#applying) return;
    this.#loading = true;
    this.#error = "";
    this.#host.requestRender();
    try {
      await this.#reloadList();
    } catch (err) {
      if (this.#closed) return;
      this.#error = this.#host.translator.text(
        "pluginmgr.failed",
        errorMessage(err),
      );
    }
    this.#loading = false;
    this.#host.requestRender();
  }

  async #reloadList(): Promise<void> {
    const items = await this.#host.listPlugins();
    if (this.#closed) return;
    this.#applyItems(items);
    this.#mode = "list";
  }

  #renderCheckbox(plugin: TUIPluginView): string {
    const checked = isBuiltinPlugin(plugin)
      ? plugin.enabled
      : this.#selected.has(plugin.id);
    return checked ? "[x]" : "[ ]";
  }

  #statusTags(plugin: TUIPluginView): string {
    const tr = this.#host.translator;
    const tags: string[] = [];
    if (isBuiltinPlugin(plugin)) {
      tags.push(tr.text("pluginmgr.builtin"));
    } else {
      tags.push(
        tr.text(plugin.trusted ? "pluginmgr.trusted" : "pluginmgr.not_trusted"),
      );
      if (plugin.loaded) tags.push(tr.text("pluginmgr.loaded"));
    }
    return tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
  }

  #detailLine(plugin: TUIPluginView): string {
    const facts: string[] = [];
    if (plugin.path !== "") facts.push(plugin.path);
    if (plugin.apiVersion > 0) facts.push(`API ${plugin.apiVersion}`);
    if (plugin.contributes.length > 0) {
      facts.push(plugin.contributes.join(", "));
    }
    if (plugin.hooks.length > 0)
      facts.push(`hooks: ${plugin.hooks.join(", ")}`);
    if (plugin.reason !== "") facts.push(plugin.reason);
    return facts.join(" · ");
  }

  /** Renders the panel inside its rounded wire frame. */
  view(terminalWidth: number): string {
    const tr = this.#host.translator;
    const width = clampWidth(terminalWidth);
    const contentWidth = Math.max(width - 6, 20);
    const lines: string[] = [
      `${BOLD}${tr.text("pluginmgr.title")}${RESET}`,
      `${DIM}${tr.text("pluginmgr.hint")}${RESET}`,
      `${DIM}${"─".repeat(Math.min(contentWidth, 40))}${RESET}`,
    ];
    if (this.#message !== "") {
      lines.push(truncateDisplay(this.#message, contentWidth));
    }
    if (this.#error !== "") {
      lines.push(truncateDisplay(this.#error, contentWidth));
    }
    if (this.#applying) {
      lines.push(`${DIM}${tr.text("pluginmgr.applying")}${RESET}`);
    }
    if (this.#loading) {
      lines.push(`${DIM}${tr.text("pluginmgr.loading")}${RESET}`);
    } else if (this.#mode === "install") {
      lines.push(
        `${tr.text("pluginmgr.install_prompt")} ${this.#inputValue}`,
        `${DIM}${tr.text("pluginmgr.install_hint")}${RESET}`,
      );
    } else if (this.#mode === "remove") {
      lines.push(tr.text("pluginmgr.remove_confirm", this.#removeID));
    } else {
      const [start, end] = visibleRange(
        this.#cursor,
        this.#items.length,
        PLUGIN_MGR_VISIBLE_ROWS,
      );
      for (let i = start; i < end; i += 1) {
        lines.push(this.#row(this.#items[i], i === this.#cursor, contentWidth));
      }
      if (this.#items.length > PLUGIN_MGR_VISIBLE_ROWS) {
        lines.push(
          `${DIM}${tr.text(
            "pluginmgr.showing",
            start + 1,
            end,
            this.#items.length,
          )}${RESET}`,
        );
      }
      const current = this.#items[this.#cursor];
      if (current !== undefined) {
        const detail = this.#detailLine(current);
        if (detail !== "") {
          lines.push(`${DIM}${truncateDisplay(detail, contentWidth)}${RESET}`);
        }
      }
    }
    lines.push(
      `${DIM}${"─".repeat(Math.min(contentWidth, 40))}${RESET}`,
      `${DIM}${tr.text(
        "pluginmgr.counter",
        this.#enabledCount(),
        this.#items.length,
      )}${RESET}`,
    );
    return frame(lines, width);
  }

  #row(plugin: TUIPluginView, current: boolean, contentWidth: number): string {
    const pointer = current ? `${ACCENT}${BOLD}> ${RESET}` : "  ";
    const check = this.#renderCheckbox(plugin);
    const name = current ? `${ACCENT}${BOLD}${plugin.id}${RESET}` : plugin.id;
    const contributes =
      plugin.contributes.length > 0
        ? ` — ${plugin.contributes.join(", ")}`
        : "";
    const label = `${pointer}${check} ${name} (${plugin.source})${this.#statusTags(
      plugin,
    )}${contributes}`;
    return truncateDisplay(label, contentWidth);
  }

  #enabledCount(): number {
    let count = 0;
    for (const plugin of this.#items) {
      if (
        isBuiltinPlugin(plugin) ? plugin.enabled : this.#selected.has(plugin.id)
      ) {
        count += 1;
      }
    }
    return count;
  }
}
