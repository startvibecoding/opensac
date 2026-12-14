// Focused tests for the framed /mcpmgr panel: CRUD, enablement, the nested
// request-header list editor, scope switching, and the Runtime reload hook.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assertEquals, assertStringIncludes } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { loadMCPConfig, type MCPServer } from "../config/mcp.ts";
import { Translator } from "./i18n.ts";
import { McpMgrPanel, type McpMgrPanelHost } from "./mcpmgr_panel.ts";
import { type KeyEvent } from "./keys.ts";
import { test } from "#testing";

function key(name: string): KeyEvent {
  return { type: "key", name } as KeyEvent;
}

function text(value: string): KeyEvent {
  return { type: "text", text: value } as KeyEvent;
}

function tempWorkDir(): string {
  return nodeRuntime.makeTempDirSync({ prefix: "opensac-mcpmgr-test-" });
}

class FakeHost implements McpMgrPanelHost {
  translator = new Translator("en");
  workDir: string;
  reloads: string[] = [];
  settled: Array<{ message: string; error?: boolean }> = [];
  renders = 0;
  reloadFailures: string[] = [];
  withReload: boolean;
  constructor(workDir: string, withReload = true) {
    this.workDir = workDir;
    this.withReload = withReload;
    if (withReload) {
      this.reload = (scope: string) => {
        this.reloads.push(scope);
        return { failures: [...this.reloadFailures] };
      };
    }
  }
  reload?: McpMgrPanelHost["reload"];
  settle(message: string, error?: boolean): void {
    this.settled.push({ message, error });
  }
  requestRender(): void {
    this.renders += 1;
  }
}

function open(host: FakeHost, scope = "project"): McpMgrPanel {
  return new McpMgrPanel(host, { close: () => {} }, scope);
}

function projectConfig(workDir: string): { mcpServers?: MCPServer[] } {
  return loadMCPConfig(join(workDir, ".opensac", "mcp.json"));
}

function addStdioServer(
  panel: McpMgrPanel,
  name: string,
  command: string,
): void {
  panel.handleKey(text("a"));
  panel.handleKey(key("enter")); // stdio
  panel.handleKey(key("enter")); // name field
  panel.handleKey(text(name));
  panel.handleKey(key("enter"));
  panel.handleKey(key("down"));
  panel.handleKey(key("down")); // command
  panel.handleKey(key("enter"));
  panel.handleKey(text(command));
  panel.handleKey(key("enter"));
  // name → type → command → args → env → headers → enabled → save
  for (let i = 0; i < 5; i += 1) panel.handleKey(key("down"));
  panel.handleKey(key("enter"));
}

test("mcpmgr adds, toggles, edits, and deletes a project server", () => {
  const workDir = tempWorkDir();
  try {
    const host = new FakeHost(workDir);
    const panel = open(host);
    assertStringIncludes(panel.view(100), "MCP Manager");
    assertStringIncludes(panel.view(100), "Scope: project");

    addStdioServer(panel, "fixture", "fixture-mcp");
    assertEquals(panel.servers.length, 1);
    assertEquals(host.reloads, ["project"]);
    assertEquals(projectConfig(workDir).mcpServers?.[0].name, "fixture");
    assertEquals(projectConfig(workDir).mcpServers?.[0].command, "fixture-mcp");
    assertEquals(projectConfig(workDir).mcpServers?.[0].enabled, true);

    // Space toggles the enabled flag and persists immediately.
    panel.handleKey(key("space"));
    assertEquals(projectConfig(workDir).mcpServers?.[0].enabled, false);
    assertEquals(host.reloads.length, 2);

    // Edit the server to an HTTP endpoint.
    panel.handleKey(key("enter"));
    panel.handleKey(key("down")); // transport
    panel.handleKey(key("enter")); // open type chooser (stdio selected)
    panel.handleKey(key("down")); // http
    panel.handleKey(key("enter"));
    panel.handleKey(key("down"));
    panel.handleKey(key("down")); // url (name → type → url)
    panel.handleKey(key("enter"));
    panel.handleKey(text("https://mcp.example.test"));
    panel.handleKey(key("enter"));
    for (let i = 0; i < 5; i += 1) panel.handleKey(key("down"));
    panel.handleKey(key("enter")); // save
    assertEquals(panel.error, "");
    const edited = projectConfig(workDir).mcpServers?.[0];
    assertEquals(edited?.type, "http");
    assertEquals(edited?.url, "https://mcp.example.test");

    // Delete with confirmation.
    panel.handleKey(text("d"));
    assertStringIncludes(panel.view(100), "Delete");
    panel.handleKey(text("y"));
    assertEquals(panel.servers.length, 0);
    assertEquals(projectConfig(workDir).mcpServers ?? [], []);
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("mcpmgr headers editor mirrors the provider headers list", () => {
  const workDir = tempWorkDir();
  try {
    const host = new FakeHost(workDir);
    const panel = open(host);
    panel.handleKey(text("a"));
    panel.handleKey(key("enter")); // stdio
    panel.handleKey(key("enter"));
    panel.handleKey(text("fixture"));
    panel.handleKey(key("enter"));
    panel.handleKey(key("down"));
    panel.handleKey(key("down"));
    panel.handleKey(key("enter"));
    panel.handleKey(text("fixture-mcp"));
    panel.handleKey(key("enter"));
    // Move to Headers (name/type/command/args/env/headers).
    for (let i = 0; i < 3; i += 1) panel.handleKey(key("down"));
    panel.handleKey(key("enter"));
    assertStringIncludes(panel.view(100), "Configure headers:");
    assertStringIncludes(panel.view(100), "+ Add Header");

    // Add a header: name then value.
    panel.handleKey(key("enter")); // add
    assertStringIncludes(panel.view(100), "Header name:");
    panel.handleKey(text("Authorization"));
    panel.handleKey(key("enter"));
    assertStringIncludes(panel.view(100), "Header value for Authorization:");
    panel.handleKey(text("Bearer token"));
    panel.handleKey(key("enter"));
    assertStringIncludes(panel.view(100), "Authorization");

    // Editing an existing header pre-fills its value.
    panel.handleKey(key("enter"));
    assertStringIncludes(panel.view(100), "Bearer token");
    panel.handleKey(text(" updated"));
    panel.handleKey(key("enter"));

    // Backspace on the selected entry deletes it.
    panel.handleKey(key("backspace"));
    assertStringIncludes(panel.view(100), "+ Add Header");

    // Add a second header and save through the form.
    panel.handleKey(key("enter")); // add
    panel.handleKey(text("X-Api-Key"));
    panel.handleKey(key("enter"));
    panel.handleKey(text("secret"));
    panel.handleKey(key("enter"));
    panel.handleKey(key("down"));
    panel.handleKey(key("down"));
    panel.handleKey(key("enter")); // done
    // Back in form; move to save (currently on headers).
    for (let i = 0; i < 2; i += 1) panel.handleKey(key("down"));
    panel.handleKey(key("enter"));
    const saved = projectConfig(workDir).mcpServers?.[0];
    assertEquals(saved?.headers?.length, 1);
    assertEquals(saved?.headers?.[0], { name: "X-Api-Key", value: "secret" });
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});

test("mcpmgr switches scopes and distinguishes reload availability", () => {
  const workDir = tempWorkDir();
  try {
    const host = new FakeHost(workDir, false);
    const panel = open(host);
    addStdioServer(panel, "project-server", "project-mcp");
    assertStringIncludes(panel.message, "/reload");
    assertEquals(host.reloads, []);

    panel.handleKey(text("g"));
    assertEquals(panel.scope, "global");
    assertStringIncludes(panel.view(100), "Scope: global");
    panel.handleKey(text("p"));
    assertEquals(panel.scope, "project");
    assertEquals(panel.servers.length, 1);
  } finally {
    nodeRuntime.removeSync(workDir, { recursive: true });
  }
});
