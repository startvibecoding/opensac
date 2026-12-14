// Focused tests for the framed /plugin manager panel: inventory rendering,
// pending enable/disable toggles and batch apply, built-in locking, install /
// remove actions, and busy re-checks.

import { assertEquals, assertStringIncludes } from "../compat/assert.ts";
import { Translator } from "./i18n.ts";
import { PluginMgrPanel, type PluginMgrPanelHost } from "./pluginmgr_panel.ts";
import { type KeyEvent } from "./keys.ts";
import { type TUIPluginView } from "./service.ts";
import { test } from "#testing";

const tr = new Translator("en");

function key(name: string): KeyEvent {
  return { type: "key", name } as KeyEvent;
}

function text(value: string): KeyEvent {
  return { type: "text", text: value } as KeyEvent;
}

function plugin(over: Partial<TUIPluginView> = {}): TUIPluginView {
  return {
    id: "acme.demo",
    source: "global",
    path: "/plugins/acme.demo",
    apiVersion: 1,
    contributes: ["tools"],
    hooks: [],
    trusted: true,
    enabled: true,
    loaded: true,
    reason: "",
    ...over,
  };
}

function builtin(over: Partial<TUIPluginView> = {}): TUIPluginView {
  return plugin({
    id: "builtin:core-tools",
    source: "builtin",
    path: "",
    contributes: ["tools"],
    trusted: true,
    enabled: true,
    loaded: true,
    reason: "always installed",
    ...over,
  });
}

class FakeHost implements PluginMgrPanelHost {
  translator = tr;
  plugins: TUIPluginView[] = [builtin(), plugin()];
  changes: Array<{ id: string; enabled: boolean }> = [];
  installs: string[] = [];
  removes: string[] = [];
  settled: Array<{ message: string; error?: boolean }> = [];
  renders = 0;
  closed = false;
  busy = false;
  listError: Error | undefined;
  async listPlugins(): Promise<TUIPluginView[]> {
    if (this.listError !== undefined) throw this.listError;
    return this.plugins.map((entry) => ({
      ...entry,
      contributes: [...entry.contributes],
      hooks: [...entry.hooks],
    }));
  }
  async setPluginEnabled(
    id: string,
    enabled: boolean,
  ): Promise<TUIPluginView[]> {
    this.changes.push({ id, enabled });
    this.plugins = this.plugins.map((entry) =>
      entry.id === id ? { ...entry, enabled } : entry,
    );
    return this.listPlugins();
  }
  async installPlugin(source: string): Promise<{ installed: string }> {
    this.installs.push(source);
    this.plugins = [
      ...this.plugins,
      plugin({ id: "acme.installed", source: "global", path: source }),
    ];
    return { installed: "acme.installed" };
  }
  async removePlugin(id: string): Promise<{ removed: string }> {
    this.removes.push(id);
    this.plugins = this.plugins.filter((entry) => entry.id !== id);
    return { removed: id };
  }
  isBusy(): boolean {
    return this.busy;
  }
  settle(message: string, error?: boolean): void {
    this.settled.push({ message, error });
  }
  requestRender(): void {
    this.renders += 1;
  }
}

async function open(host: FakeHost): Promise<PluginMgrPanel> {
  const panel = new PluginMgrPanel(host, {
    close: () => {
      host.closed = true;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return panel;
}

async function press(panel: PluginMgrPanel, ev: KeyEvent): Promise<void> {
  panel.handleKey(ev);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("pluginmgr lists built-ins and packages with status details", async () => {
  const host = new FakeHost();
  host.plugins = [
    builtin(),
    plugin({ id: "acme.demo", trusted: false, loaded: false }),
  ];
  const panel = await open(host);
  assertEquals(panel.closed, false);
  const view = panel.view(100);
  assertStringIncludes(view, "Plugin Manager");
  assertStringIncludes(view, "builtin:core-tools");
  assertStringIncludes(view, "acme.demo");
  assertStringIncludes(view, "(builtin)");
  assertStringIncludes(view, "not trusted");
  assertStringIncludes(view, "2/2 enabled");
  await press(panel, key("down"));
  assertStringIncludes(panel.view(100), "/plugins/acme.demo");
});

test("pluginmgr toggles packages and applies the pending diff once", async () => {
  const host = new FakeHost();
  host.plugins = [
    builtin(),
    plugin({ id: "a", enabled: true }),
    plugin({ id: "b", enabled: false }),
    plugin({ id: "c", enabled: true }),
  ];
  const panel = await open(host);
  // Cursor starts on the builtin; move to package "a" and toggle it off.
  await press(panel, key("down"));
  await press(panel, text(" "));
  await press(panel, key("down"));
  await press(panel, text(" ")); // b on
  await press(panel, key("enter"));
  assertEquals(host.changes, [
    { id: "b", enabled: true },
    { id: "a", enabled: false },
  ]);
  assertEquals(panel.closed, true);
  assertEquals(host.closed, true);
  assertEquals(host.settled.length, 1);
  assertStringIncludes(host.settled[0].message, "a");
  assertStringIncludes(host.settled[0].message, "b");
});

test("pluginmgr enter without changes settles no_change", async () => {
  const host = new FakeHost();
  host.plugins = [builtin(), plugin({ id: "a", enabled: true })];
  const panel = await open(host);
  await press(panel, key("enter"));
  assertEquals(host.changes, []);
  assertEquals(panel.closed, true);
  assertEquals(host.settled[0].message, tr.text("pluginmgr.no_change"));
});

test("pluginmgr locks built-in capabilities and refuses toggles", async () => {
  const host = new FakeHost();
  host.plugins = [builtin()];
  const panel = await open(host);
  assertStringIncludes(panel.view(100), "(builtin)");
  await press(panel, text(" "));
  assertStringIncludes(
    panel.view(100),
    tr.text("pluginmgr.locked", "builtin:core-tools"),
  );
  await press(panel, key("enter"));
  assertEquals(host.changes, []);
  assertEquals(host.settled[0].message, tr.text("pluginmgr.no_change"));
});

test("pluginmgr esc/q close without applying pending toggles", async () => {
  const host = new FakeHost();
  host.plugins = [plugin({ id: "a" })];
  const panel = await open(host);
  await press(panel, text(" "));
  await press(panel, key("escape"));
  assertEquals(panel.closed, true);
  assertEquals(host.changes, []);

  const host2 = new FakeHost();
  host2.plugins = [plugin({ id: "a" })];
  const panel2 = await open(host2);
  await press(panel2, text(" "));
  await press(panel2, text("q"));
  assertEquals(panel2.closed, true);
  assertEquals(host2.changes, []);
});

test("pluginmgr re-checks busy state before applying", async () => {
  const host = new FakeHost();
  host.plugins = [plugin({ id: "a" })];
  const panel = await open(host);
  await press(panel, text(" "));
  host.busy = true;
  await press(panel, key("enter"));
  assertEquals(host.changes, []);
  assertEquals(panel.closed, false);
  assertStringIncludes(panel.view(100), tr.text("pluginmgr.busy"));
});

test("pluginmgr installs a package from an entered source", async () => {
  const host = new FakeHost();
  host.plugins = [plugin({ id: "a" })];
  const panel = await open(host);
  await press(panel, text("i"));
  assertStringIncludes(panel.view(100), tr.text("pluginmgr.install_prompt"));
  await press(panel, key("enter"));
  assertStringIncludes(panel.view(100), tr.text("pluginmgr.install_required"));
  await press(panel, text("./fixture"));
  await press(panel, key("enter"));
  assertEquals(host.installs, ["./fixture"]);
  assertStringIncludes(panel.view(100), "acme.installed");
  assertStringIncludes(
    panel.view(100),
    tr.text("pluginmgr.installed", "acme.installed"),
  );
});

test("pluginmgr removes a package after y confirmation", async () => {
  const host = new FakeHost();
  host.plugins = [builtin(), plugin({ id: "acme.demo" })];
  const panel = await open(host);
  await press(panel, key("down"));
  await press(panel, text("d"));
  assertStringIncludes(
    panel.view(100),
    tr.text("pluginmgr.remove_confirm", "acme.demo"),
  );
  await press(panel, text("y"));
  assertEquals(host.removes, ["acme.demo"]);
  assertStringIncludes(
    panel.view(100),
    tr.text("pluginmgr.removed", "acme.demo"),
  );
  assertEquals(panel.items.length, 1);
});

test("pluginmgr closes with pluginmgr.empty when nothing is found", async () => {
  const host = new FakeHost();
  host.plugins = [];
  const panel = await open(host);
  assertEquals(panel.closed, true);
  assertEquals(host.settled[0].message, tr.text("pluginmgr.empty"));
});

test("pluginmgr reports a list failure as an error settle", async () => {
  const host = new FakeHost();
  host.listError = new Error("inventory unavailable");
  const panel = await open(host);
  assertEquals(panel.closed, true);
  assertEquals(host.settled[0].error, true);
  assertStringIncludes(host.settled[0].message, "inventory unavailable");
});
