import { assert, assertEquals } from "../compat/assert.ts";
import { defaultSettings, type Settings } from "../config/settings.ts";
import { createManager } from "../sandbox/sandbox.ts";
import { runtime } from "../platform/runtime.ts";
import { Level } from "../sandbox/sandbox.ts";
import { MODE_AGENT, MODE_OS, MODE_YOLO } from "./source.ts";
import { resolveRunSandbox } from "./mode_sandbox.ts";
import { test } from "#testing";

function settingsWith(sandbox: Settings["sandbox"]): Settings {
  const s = defaultSettings();
  s.sandbox = sandbox;
  return s;
}

test("resolveRunSandbox yolo and os default to none", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: false,
    level: "none",
    allowNetwork: false,
  });
  for (const mode of [MODE_YOLO, MODE_OS]) {
    const resolved = resolveRunSandbox(
      mode,
      project,
      settings,
      undefined,
      undefined,
      false,
    );
    assertEquals(resolved.sandbox.level(), Level.None);
    assertEquals(resolved.error, undefined);
  }
});

test("resolveRunSandbox agent defaults to the standard sandbox", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: false,
    level: "none",
    allowNetwork: false,
  });
  const resolved = resolveRunSandbox(
    MODE_AGENT,
    project,
    settings,
    createManager(project),
    undefined,
    false,
  );
  assertEquals(resolved.sandbox.level(), Level.Standard);
  if (resolved.error !== undefined) {
    assert(resolved.error.message.includes("requires standard sandbox"));
  }
});

test("resolveRunSandbox honors explicit sandbox in yolo", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: true,
    level: "standard",
    allowNetwork: false,
  });
  const resolved = resolveRunSandbox(
    MODE_YOLO,
    project,
    settings,
    undefined,
    undefined,
    false,
  );
  assertEquals(resolved.sandbox.level(), Level.Standard);
});

test("resolveRunSandbox inherited bound can only tighten", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: false,
    level: "none",
    allowNetwork: false,
  });
  const resolved = resolveRunSandbox(
    MODE_AGENT,
    project,
    settings,
    undefined,
    undefined,
    false,
    Level.Strict,
  );
  assertEquals(resolved.sandbox.level(), Level.Strict);
});

test("resolveRunSandbox agent fails closed when the backend cannot be realized", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: false,
    level: "none",
    allowNetwork: false,
  });
  const invalidManager = createManager(project, { deniedPaths: [project] });
  const resolved = resolveRunSandbox(
    MODE_AGENT,
    project,
    settings,
    invalidManager,
    undefined,
    false,
  );
  assertEquals(resolved.sandbox.level(), Level.Standard);
  assert(resolved.error !== undefined);
  assert(resolved.error.message.includes("bash requires standard sandbox"));
});

test("resolveRunSandbox ignores a stale fallback error in yolo and os", () => {
  const project = runtime.makeTempDirSync({ prefix: "opensac-run-sbx-" });
  const settings = settingsWith({
    enabled: false,
    level: "none",
    allowNetwork: false,
  });
  const invalidManager = createManager(project, { deniedPaths: [project] });
  // Simulate the manager having attempted a best-effort standard sandbox once.
  invalidManager.setLevel(Level.Standard);
  assert(invalidManager.fallbackError() !== undefined);
  for (const mode of [MODE_YOLO, MODE_OS]) {
    const resolved = resolveRunSandbox(
      mode,
      project,
      settings,
      invalidManager,
      undefined,
      false,
    );
    assertEquals(resolved.sandbox.level(), Level.None);
    assertEquals(resolved.error, undefined);
  }
});
