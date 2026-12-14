// Session-level wiring for the TUI /plugin manager command and panel.

import { runtime } from "../platform/runtime.ts";
import { assertEquals, assertStringIncludes } from "../compat/assert.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";
import { createFakeTUIService } from "./service.ts";
import { TUISession } from "./tui_session.ts";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test("/plugin opens the framed plugin manager and aliases resolve", async () => {
  const service = createFakeTUIService();
  const session = new TUISession(
    {
      provider: "test-provider",
      model: "",
      mode: "yolo",
      thinking: "",
      workDir: runtime.cwd(),
      version: "test",
      tuilang: "en",
    },
    service,
  );
  try {
    await session.start();
    await session.handleSubmit("/plugin");
    await settle();
    assertEquals(session.pluginMgrPanelOpen, true);
    assertStringIncludes(session.pluginMgrPanelView(), "Plugin Manager");
    assertStringIncludes(session.pluginMgrPanelView(), "demo.plugin");
    // Esc closes the panel without changing anything.
    session.handlePluginMgrKey({ type: "key", name: "escape", alt: false });
    assertEquals(session.pluginMgrPanelOpen, false);

    await session.handleSubmit("/pluginmgr");
    await settle();
    assertEquals(session.pluginMgrPanelOpen, true);
  } finally {
    await session.close();
  }
});

test("/plugin install and remove route through the Core service", async () => {
  const service = createFakeTUIService();
  const session = new TUISession(
    {
      provider: "test-provider",
      model: "",
      mode: "yolo",
      thinking: "",
      workDir: runtime.cwd(),
      version: "test",
      tuilang: "en",
    },
    service,
  );
  try {
    await session.start();
    await session.handleSubmit("/plugin install ./fixture");
    assertEquals(service.pluginInstalls, ["./fixture"]);
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "Installed plugin ./fixture",
    );
    await session.handleSubmit("/plugin remove demo.plugin");
    assertEquals(service.pluginRemoves, ["demo.plugin"]);
    assertStringIncludes(
      session.controller.store.messages.join("\n"),
      "Removed plugin demo.plugin",
    );
  } finally {
    await session.close();
  }
});
