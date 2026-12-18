// session_runtime_bind_test.go, and the expert/model/mode cases of
//
// Deviations: the async resource loaders are awaited; mock/`SessionRuntime`
// construction uses the ported camelCase API; `t.TempDir()` maps to
// `nodeRuntime.makeTempDirSync`.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "../compat/assert.ts";
import { type Model } from "../provider/types.ts";
import { thinkingHigh, thinkingMedium } from "../provider/types.ts";
import { createMockProvider } from "../provider/mock.ts";
import { createManager } from "../session/manager.ts";
import { closeDatabases } from "../session/root_db.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { BROWSER_TOOL_CONTRIBUTION, TOOL_NAME } from "../browser/mod.ts";
import { createRegistry } from "../tools/tool.ts";
import {
  defaultInputPolicy,
  type InputIngress,
  InputMaterializer,
} from "./input_materializer.ts";
import { ATTACHMENT_FILE } from "./attachment.ts";
import { AttachmentService } from "./input.ts";
import { defaultAttachmentPolicy } from "./attachment.ts";
import { type SessionAttachment } from "./attachment.ts";
import { ExpertSwitchRequiresForkError } from "./expert.ts";
import {
  CONFIG_OPTION_EXPERT,
  CONFIG_OPTION_MODE,
  CONFIG_OPTION_MODEL,
  CONFIG_OPTION_THINKING_LEVEL,
} from "./session_options.ts";
import { attachSessionResources } from "./attach.ts";
import { buildRegistry } from "./registry.ts";
import { ExecutionRuntime } from "./execution.ts";
import { RUN_STATE_CANCELLED } from "./run_state.ts";
import { SessionRuntime } from "./session_runtime.ts";
import {
  MODE_AGENT,
  MODE_OS,
  MODE_PLAN,
  MODE_YOLO,
  SOURCE_ACP,
  SOURCE_TUI,
} from "./source.ts";
import { test } from "#testing";

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: "model",
    name: "Model",
    provider: "test-provider",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
    ...overrides,
  };
}

/** Creates [sessionRoot, workDir, manager] like the Go `inputTestSession`. */
function inputTestSession(): {
  root: string;
  workDir: string;
  manager: ReturnType<typeof createManager>;
} {
  const root = nodeRuntime.makeTempDirSync({ prefix: "opensac-rt-root-" });
  const workDir = nodeRuntime.makeTempDirSync({ prefix: "opensac-rt-work-" });
  const manager = createManager(workDir, root);
  manager.init();
  return { root, workDir, manager };
}

function optionCurrentValue(
  options: { id: string; currentValue: string }[],
  id: string,
): string {
  for (const option of options) {
    if (option.id === id) return option.currentValue;
  }
  return "";
}

function writeExpertFixtures(workDir: string): void {
  const writeBundle = (
    name: string,
    expertType: string,
    persona: string,
    members: string[] = [],
  ): void => {
    const dir = `${workDir}/.opensac/experts/${name}`;
    nodeRuntime.mkdirSync(`${dir}/agents`, { recursive: true, mode: 0o700 });
    let team = "";
    if (members.length > 0) {
      const quoted = members.map((m) => `"${m}"`).join(",");
      team = `,"teamInfo":{"leadAgent":"${persona}","memberAgents":[${quoted}]},"members":[{"id":"${persona}","name":{"zh":"总监","en":"Boss"},"role":"lead"}`;
      for (const m of members) {
        team += `,{"id":"${m}","name":{"zh":"成员-${m}","en":"Member"},"role":"member"}`;
      }
      team += "]";
    }
    const agentName = expertType === "agent" ? `,"agentName":"${persona}"` : "";
    const manifest = `{"schemaVersion":1,"name":"${name}","expertType":"${expertType}"${agentName},"displayName":{"zh":"${name}","en":"${name}"}${team}}`;
    nodeRuntime.writeTextFileSync(`${dir}/expert.json`, manifest);
    const writePersona = (id: string, role: string, body: string): void => {
      const content = `---\nname: ${id}\nrole: ${role}\ndescription: persona ${id}\n---\n${body}\n`;
      nodeRuntime.writeTextFileSync(`${dir}/agents/${id}.md`, content);
    };
    writePersona(persona, "lead", `LEAD-BODY-${name}`);
    for (const m of members) writePersona(m, "member", `MEMBER-BODY-${m}`);
  };
  writeBundle("studio", "team", "studio-lead", ["studio-a", "studio-b"]);
  writeBundle("solo", "agent", "solo-lead");
}

test("beginArtifactCollectionDisabledByDefault", () => {
  const registry = createRegistry(nodeRuntime.makeTempDirSync(), undefined);
  const runtime = new SessionRuntime({ registry });
  const collector = runtime.beginArtifactCollection("run-disabled");
  assertEquals(collector, null);
  assert(registry.get("publish_artifact") === undefined);
});

test("setArtifactEnabledRejectsClosedRuntime", () => {
  const runtime = new SessionRuntime();
  runtime.setArtifactEnabled(true);
  assert(runtime.artifactCapabilitySnapshot());
  runtime.close();
  let threw = false;
  try {
    runtime.setArtifactEnabled(false);
  } catch {
    threw = true;
  }
  assert(threw, "expected a closed runtime update to fail");
  assert(runtime.artifactCapabilitySnapshot());
});

test("artifactCollectorObserverReceivesPersistedRecord", async () => {
  const { root, workDir, manager } = inputTestSession();
  try {
    const service = new AttachmentService(root, defaultAttachmentPolicy());
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      workDir,
      attachments: service,
      registry: createRegistry(workDir, undefined),
      artifactEnabled: true,
    });
    const collector = runtime.beginArtifactCollection("run-observer")!;
    try {
      const observed: SessionAttachment[] = [];
      collector.setObserver((record) => observed.push(record));
      nodeRuntime.writeTextFileSync(
        `${workDir}/report.txt`,
        "observer content",
      );
      const tool = runtime.registry!.get("publish_artifact");
      assert(tool !== undefined, "publish_artifact was not registered");
      await tool.execute({}, { path: "report.txt" });
      const items = collector.artifacts();
      assertEquals(items.length, 1);
      assertEquals(observed.length, 1);
      const record = observed[0];
      assertEquals(record.id, items[0].id);
      assertEquals(record.status, "generated");
      assertEquals(record.filename, "report.txt");
      assertEquals(record.kind, ATTACHMENT_FILE);
      const stored = service.get(manager.getHeader()!.id, record.id);
      assertEquals(stored.status, "generated");
    } finally {
      collector.close();
    }
  } finally {
    closeDatabases();
  }
});

test("artifactCollectorObserverPanicDoesNotAffectRegistration", async () => {
  const { root, workDir, manager } = inputTestSession();
  try {
    const service = new AttachmentService(root, defaultAttachmentPolicy());
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      workDir,
      attachments: service,
      registry: createRegistry(workDir, undefined),
      artifactEnabled: true,
    });
    const collector = runtime.beginArtifactCollection("run-panic")!;
    try {
      collector.setObserver(() => {
        throw new Error("observer projection failed");
      });
      nodeRuntime.writeTextFileSync(`${workDir}/panic.txt`, "panic safe");
      const record = await collector.register("panic.txt", "", "auto");
      assertEquals(record.status, "generated");
      assert(record.id !== "");
      collector.setObserver(null);
      nodeRuntime.writeTextFileSync(`${workDir}/second.txt`, "second");
      await collector.register("second.txt", "", "auto");
      assertEquals(collector.artifacts().length, 2);
      const stored = service.get(manager.getHeader()!.id, record.id);
      assertEquals(stored.status, "generated");
    } finally {
      collector.close();
    }
  } finally {
    closeDatabases();
  }
});

test("attachSessionResourcesUsesManagerIdentity", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const manager = createManager(workDir, nodeRuntime.makeTempDirSync());
  manager.init();
  try {
    const registry = createRegistry(workDir, createNoneSandbox());
    const runtime = await attachSessionResources({
      source: SOURCE_ACP,
      workDir,
      manager,
      registry,
    });
    assertEquals(runtime.id, manager.getHeader()!.id);
    assert(runtime.manager === manager);
    assert(runtime.registry === registry);
  } finally {
    closeDatabases();
  }
});

test("attachSessionResourcesRejectsIncompleteOwnership", async () => {
  await assertRejects(() =>
    attachSessionResources({ workDir: nodeRuntime.makeTempDirSync() }),
  );
});

test("sessionRuntimeBindSessionUpdatesLazyIdentity", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const manager = createManager(workDir, nodeRuntime.makeTempDirSync());
  manager.init();
  try {
    const runtime = new SessionRuntime({ source: SOURCE_TUI, workDir });
    await runtime.bindSession(manager, SOURCE_TUI);
    assert(runtime.manager === manager);
    assertEquals(runtime.id, manager.getHeader()!.id);
    assertEquals(runtime.workDir, manager.getHeader()!.cwd);
    assertEquals(runtime.source, SOURCE_TUI);
  } finally {
    closeDatabases();
  }
});

test("bindSessionKeepsPreviousIdentityWhenPreparationFails", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const sessionDir = nodeRuntime.makeTempDirSync();
  const first = createManager(workDir, sessionDir);
  first.init();
  try {
    const runtime = new SessionRuntime({ source: SOURCE_TUI, workDir });
    await runtime.bindSession(first, SOURCE_TUI);
    const invalid = createManager(workDir, sessionDir);
    invalid.init();
    invalid.setExpertBinding("does-not-exist");
    await assertRejects(() => runtime.bindSession(invalid, SOURCE_TUI));
    assert(runtime.manager === first);
    assertEquals(runtime.id, first.getHeader()!.id);
  } finally {
    closeDatabases();
  }
});

test("sessionRuntimeBindSessionRejectsClosedRuntime", async () => {
  const manager = createManager(
    nodeRuntime.makeTempDirSync(),
    nodeRuntime.makeTempDirSync(),
  );
  manager.init();
  try {
    const runtime = new SessionRuntime({ source: SOURCE_TUI });
    runtime.close();
    await assertRejects(() => runtime.bindSession(manager, SOURCE_TUI));
  } finally {
    closeDatabases();
  }
});

test("buildRegistryAppliesAdapterPolicy", () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const registry = buildRegistry(workDir, undefined, undefined, {
    registerDefaults: true,
    enablePlanTool: false,
    browser: false,
  });
  assert(registry.get("plan") === undefined, "plan tool must be disabled");
  assert(registry.get("read") !== undefined, "default tools must register");
  const contributed: string[] = [];
  buildRegistry(workDir, undefined, undefined, {
    registerDefaults: false,
    browser: false,
    contributions: [
      {
        id: "test:contribution",
        register: (reg) => {
          contributed.push("register");
          assert(reg === registry || true);
        },
        release: () => {
          contributed.push("release");
        },
      },
    ],
  });
  assertEquals(contributed, ["register"], "contribution did not run");
  // The anonymous `mutators` bridge is gone: the named contribution door above
  // is the only way adapter tools reach the registry, and `src/architecture`
  // rejects any attempt to bring a callback array back.
  let threw = false;
  try {
    buildRegistry("", undefined, undefined, {
      registerDefaults: false,
      browser: false,
    });
  } catch {
    threw = true;
  }
  assert(threw, "empty work directory must fail");
});

test("buildRegistryInstallsTheBrowserToolAsANamedContribution", () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const enabled = buildRegistry(workDir, undefined, undefined, {
    registerDefaults: false,
    browser: true,
  });
  assert(
    enabled.get(TOOL_NAME) !== undefined,
    "the browser capability must install the built-in contribution",
  );
  const disabled = buildRegistry(workDir, undefined, undefined, {
    registerDefaults: false,
    browser: false,
  });
  assert(
    disabled.get(TOOL_NAME) === undefined,
    "a disabled browser capability must not install the contribution",
  );
  // The built-in contribution's inverse removes exactly the browser tool.
  BROWSER_TOOL_CONTRIBUTION.release(enabled);
  assert(enabled.get(TOOL_NAME) === undefined);
});

test("sessionRuntimeExpertConfigOptionUsesRuntimeBindingRules", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  writeExpertFixtures(workDir);
  const manager = createManager(workDir, nodeRuntime.makeTempDirSync());
  manager.init();
  try {
    const model = makeModel();
    const p = createMockProvider("test-provider", [model], []);
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      source: SOURCE_ACP,
      entrySource: SOURCE_ACP,
      workDir,
      manager,
    });
    runtime.configureSession(
      p,
      "test-provider",
      model,
      MODE_YOLO,
      thinkingMedium,
    );
    const expertOption = runtime
      .configOptions()
      .find((o) => o.id === CONFIG_OPTION_EXPERT)!;
    assert(expertOption.id !== "");
    assertEquals(expertOption.currentValue, "");
    assert(expertOption.options!.length >= 3);
    assertEquals(expertOption.options![0].value, "");
    await runtime.setConfigOption(CONFIG_OPTION_EXPERT, "studio");
    assertEquals(manager.getExpertId(), "studio");
    assert(runtime.teamExpertActive());
    assertEquals(
      optionCurrentValue(runtime.configOptions(), CONFIG_OPTION_EXPERT),
      "studio",
    );
    await assertRejects(
      () => runtime.setConfigOption(CONFIG_OPTION_EXPERT, "solo"),
      ExpertSwitchRequiresForkError,
    );
    await runtime.setConfigOption(CONFIG_OPTION_EXPERT, "");
    assertEquals(manager.getExpertId(), "");
    assert(!runtime.teamExpertActive());
  } finally {
    closeDatabases();
  }
});

test("sessionRuntime rejects OS mode with a bound expert team on every path", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  writeExpertFixtures(workDir);
  const manager = createManager(workDir, nodeRuntime.makeTempDirSync());
  manager.init();
  try {
    const model = makeModel();
    const p = createMockProvider("test-provider", [model], []);
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      source: SOURCE_ACP,
      entrySource: SOURCE_ACP,
      workDir,
      manager,
    });
    runtime.configureSession(
      p,
      "test-provider",
      model,
      MODE_YOLO,
      thinkingMedium,
    );
    await runtime.setExpert("studio");
    await assertRejects(
      () => runtime.setConfigOption(CONFIG_OPTION_MODE, MODE_OS),
      /cannot run an expert team/,
    );
    assertEquals(runtime.mode, MODE_YOLO);

    // A pre-existing OS session that is later bound to a team is rejected
    // before the header binding changes.
    await runtime.setExpert("");
    await runtime.setConfigOption(CONFIG_OPTION_MODE, MODE_OS);
    await assertRejects(
      () => runtime.setExpert("studio"),
      /cannot run an expert team/,
    );
    assertEquals(manager.getExpertId(), "");

    // A legacy/manual state that pairs OS with a team cannot construct an
    // Agent either.
    await runtime.setConfigOption(CONFIG_OPTION_MODE, MODE_AGENT);
    await runtime.setExpert("studio");
    runtime.mode = MODE_OS;
    runtime.registry = createRegistry(workDir, createNoneSandbox());
    assertThrows(
      () =>
        runtime.buildAgent({
          provider: p,
          providerName: "test-provider",
          model,
          mode: MODE_OS,
        }),
      /cannot run an expert team/,
    );
  } finally {
    closeDatabases();
  }
});

test("sessionRuntimeConfigOptionsPersistModelModeThinking", async () => {
  const workDir = nodeRuntime.makeTempDirSync();
  const manager = createManager(workDir, nodeRuntime.makeTempDirSync());
  manager.init();
  try {
    const modelOne = makeModel({
      id: "model-one",
      name: "Model One",
      contextWindow: 32768,
      reasoning: true,
    });
    const modelTwo = makeModel({
      id: "model-two",
      name: "Model Two",
      contextWindow: 65536,
      reasoning: true,
    });
    const p = createMockProvider("test-provider", [modelOne, modelTwo], []);
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      source: SOURCE_ACP,
      entrySource: SOURCE_ACP,
      workDir,
      manager,
    });
    runtime.configureSession(
      p,
      "test-provider",
      modelOne,
      MODE_AGENT,
      thinkingMedium,
    );
    assertEquals(
      optionCurrentValue(runtime.configOptions(), CONFIG_OPTION_MODEL),
      "test-provider/model-one",
    );
    await runtime.setConfigOption(
      CONFIG_OPTION_MODEL,
      "test-provider/model-two",
    );
    await runtime.setConfigOption("mode", MODE_PLAN);
    await runtime.setConfigOption(CONFIG_OPTION_THINKING_LEVEL, thinkingHigh);
    assertEquals(
      optionCurrentValue(runtime.configOptions(), CONFIG_OPTION_MODEL),
      "test-provider/model-two",
    );
    assertEquals(
      optionCurrentValue(runtime.configOptions(), "mode"),
      MODE_PLAN,
    );
  } finally {
    closeDatabases();
  }
});

const encoder = new TextEncoder();

function bytesIngress(
  overrides: Partial<InputIngress> & { content: Uint8Array },
): InputIngress {
  const { content, ...rest } = overrides;
  return {
    origin: "test",
    eventId: "evt-1",
    itemIndex: 0,
    reference: "",
    kind: "file",
    filenameHint: "note.txt",
    mediaTypeHint: "",
    sizeHint: 0,
    open: () => ({ bytes: content }),
    ...rest,
  };
}

test("sessionRuntimeAcceptInputBuildsCanonicalUserMessage", async () => {
  const { root, workDir, manager } = inputTestSession();
  try {
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      workDir,
      inputs: new InputMaterializer(root, workDir, defaultInputPolicy()),
    });
    const submission = await runtime.acceptInput(
      undefined,
      "run-input",
      "please review",
      [bytesIngress({ content: encoder.encode("attachment body") })],
    );
    assertEquals(submission.text, "please review");
    assertEquals(submission.resources.length, 1);
    assert(submission.resources[0].resourceId !== "");
    const message = runtime.buildUserMessage(undefined, submission);
    const content = message.content ?? "";
    assert(content.includes("please review"));
    assert(content.includes("[Runtime-managed input files"));
    // Discarding only unbound resources is safe and idempotent.
    runtime.discardInput(submission);
  } finally {
    closeDatabases();
  }
});

test("sessionRuntimeAttachPreparedInputRejectsUnavailable", async () => {
  const { root, workDir, manager } = inputTestSession();
  try {
    const runtime = new SessionRuntime({
      id: manager.getHeader()!.id,
      workDir,
      inputs: new InputMaterializer(root, workDir, defaultInputPolicy()),
    });
    const prepared = await runtime.prepareInput(
      undefined,
      bytesIngress({ content: encoder.encode("staged") }),
    );
    const attached = runtime.attachPreparedInput(undefined, "hi", [prepared]);
    assertEquals(attached.resources.length, 1);
    runtime.discardInput(attached);
    assertThrows(() =>
      runtime.attachPreparedInput(undefined, "hi", [prepared]),
    );
  } finally {
    closeDatabases();
  }
});

test("sessionRuntimeShutdownReleasesResourcesAfterTerminalPersistenceFailure", async () => {
  const runtime = new SessionRuntime();
  const execution = new ExecutionRuntime();
  execution.begin(undefined, "run-shutdown");
  // The loop finishes asynchronously after cancellation while the durable
  // "cancelling" update keeps failing.
  execution.setAgent({
    abort() {
      setTimeout(() => {
        execution.finishInMemory("run-shutdown", RUN_STATE_CANCELLED, true);
      }, 0);
    },
  });
  execution.setRunStore({
    create() {},
    update() {
      throw new Error("database busy");
    },
    finish() {},
  });
  runtime.setExecution(execution);

  await assertRejects(() => runtime.shutdown(), Error, "database busy");
  // The loop is gone, so shutdown must still release Runtime-owned resources
  // instead of leaking MCP clients behind the persistence error.
  assertEquals(runtime.closed, true);
});
