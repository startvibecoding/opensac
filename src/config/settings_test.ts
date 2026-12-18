// settings_sparse_test.go, settings_maintenance_test.go, manage_additions_test.go.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { assert, assertEquals, assertThrows } from "../compat/assert.ts";
import * as path from "../compat/path.ts";
import {
  defaultProviderConfig,
  defaultSettings,
  effectiveImageGeneration,
  getGlobalSkillsDir,
  getModelConfig,
  getProviderConfig,
  getSessionDir,
  getShell,
  globalSettingsPath,
  isACPArtifactEnabled,
  isArtifactEnabled,
  isAttachmentStorageReclaimEnabled,
  isPlanToolEnabled,
  isProjectDir,
  isUpdateCheckEnabled,
  isWebSearchEnabled,
  loadGlobalSettingsOrDefault,
  loadGlobalSettingsSparse,
  loadSettings,
  loadSettingsFor,
  loadSettingsWithMeta,
  marshalSettings,
  mergeModelConfigs,
  type ModelConfig,
  modelMaxTokensWasSet,
  normalizeSamplingPtr,
  parseSettings,
  projectSettingsPath,
  resolveCoreConfig,
  resolveKey,
  resolveKeyValue,
  resolveModelConfig,
  resolveProviderHeaders,
  recordModelCompatFallback,
  saveGlobalSettingsPatch,
  setModelMaxTokens,
  skillsDisabled,
  toolExecutionEffectiveMaxConcurrency,
  toolExecutionEffectiveMode,
  resolveProviderConfig,
} from "./mod.ts";
import { test } from "#testing";

const SAVED_ENV = [
  "OPENSAC_DIR",
  "VIBECODING_PROVIDER",
  "VIBECODING_MODEL",
  "VIBECODING_MODE",
  "VIBECODING_THINKING",
];

function withConfigDir(fn: (tmp: string) => void): void {
  const tmp = nodeRuntime.makeTempDirSync({ prefix: "cfg-" });
  const prevWd = nodeRuntime.cwd();
  const saved = SAVED_ENV.map((k) => [k, nodeRuntime.env.get(k)] as const);
  nodeRuntime.env.set("OPENSAC_DIR", path.join(tmp, "config"));
  for (const k of [
    "VIBECODING_PROVIDER",
    "VIBECODING_MODEL",
    "VIBECODING_MODE",
    "VIBECODING_THINKING",
  ]) {
    nodeRuntime.env.delete(k);
  }
  try {
    fn(tmp);
  } finally {
    nodeRuntime.chdir(prevWd);
    for (const [k, v] of saved) {
      if (v === undefined) nodeRuntime.env.delete(k);
      else nodeRuntime.env.set(k, v);
    }
  }
}

test("defaultSettings", () => {
  const s = defaultSettings();
  assertEquals(s.defaultProvider, "deepseek-openai");
  assertEquals(s.defaultModel, "deepseek-flash");
  assertEquals(s.defaultMode, "yolo");
  assertEquals(s.authored, false);
  assert(!isArtifactEnabled(s) && !isACPArtifactEnabled(s));
  s.enableArtifact = true;
  assert(isArtifactEnabled(s) && !isACPArtifactEnabled(s));
  s.enableArtifact = false;
  s.enableACPArtifact = true;
  assert(!isArtifactEnabled(s) && isACPArtifactEnabled(s));

  assert(Object.keys(s.providers!).length >= 35);
  assertEquals(s.providers!.openai.maxImagesPerRequest, 1500);
  for (const name of [
    "openai",
    "anthropic",
    "xiaomi",
    "google-gemini",
    "google-vertex",
    "openrouter",
    "openrouter-free-models",
    "minimax",
    "zai",
    "modelscope",
    "alibaba-standard",
    "alibaba-coding-plan",
    "alibaba-token-plan",
    "moark",
    "groq",
    "moonshotai",
    "xai",
    "together",
    "fireworks",
    "kimi-coding",
    "xiaomi-token-plan-cn",
  ]) {
    assert(s.providers![name], `missing provider ${name}`);
  }
  assertEquals(
    s.providers!["kimi-coding"].headers!["User-Agent"],
    "opencode/1.17.18",
  );
  for (const name of ["openai", "codeok", "yescode"]) {
    assertEquals(
      s.providers![name].headers!["User-Agent"],
      "codex_cli_rs/0.144.4",
    );
  }
  const kimi = s.providers!["kimi-coding"];
  assertEquals(kimi.baseUrl, "https://api.kimi.com/coding/v1");
  assertEquals(kimi.api, "openai-chat");
  assertEquals(kimi.thinkingFormat, "kimi");
  const k3 = kimi.models.find((m) => m.id === "k3");
  assert(k3 && k3.reasoning && k3.contextWindow === 1000000);
  const k3256 = kimi.models.find((m) => m.id === "k3-256k");
  assert(
    k3256 &&
      k3256.reasoning &&
      k3256.contextWindow === 262144 &&
      k3256.maxTokens === undefined,
  );

  assertEquals(s.defaultThinkingLevel, "medium");
  assertEquals(s.statusLine!.enabled, false);
  assertEquals(s.statusLine!.type, "command");
  assertEquals(s.statusLine!.timeoutMs, 800);
  assertEquals(s.statusLine!.fallback, "builtin");
  assertEquals(s.webSearch!.enabled, false);
  assertEquals(s.webSearch!.provider, "openai");
  assertEquals(s.webSearch!.providerType, "openai-responses");
  assertEquals(s.webSearch!.model, undefined);
  assertEquals(s.retry, { enabled: true, maxRetries: 5, baseDelayMs: 3000 });
  assertEquals(s.core, {
    host: "127.0.0.1",
    port: 27183,
    auth: false,
    passwords: [],
  });
  assertEquals(resolveCoreConfig(s), {
    host: "127.0.0.1",
    port: 27183,
    auth: false,
    passwords: [],
  });
});

test("core settings merge field-by-field", () => {
  const global = parseSettings(defaultSettings(), {
    core: {
      host: "0.0.0.0",
      port: 0,
      auth: false,
      passwords: ["global-password"],
    },
  });
  const project = parseSettings(global, {
    core: {
      port: 4310,
      auth: true,
      passwords: ["project-password"],
    },
  });

  assertEquals(project.core, {
    host: "0.0.0.0",
    port: 4310,
    auth: true,
    passwords: ["project-password"],
  });
});

test("core settings serialize explicit values", () => {
  const data = marshalSettings({
    core: {
      host: "0.0.0.0",
      port: 0,
      auth: false,
      passwords: [],
    },
  });
  assertEquals(JSON.parse(data).core, {
    host: "0.0.0.0",
    port: 0,
    auth: false,
    passwords: [],
  });
  assertEquals(parseSettings({}, data).core, {
    host: "0.0.0.0",
    port: 0,
    auth: false,
    passwords: [],
  });
});

test("default settings approval and plan tool", () => {
  const s = defaultSettings();
  assertEquals(s.approval!.confirmBeforeWrite, false);
  assertEquals(s.approval!.aiAutoReview, true);
  assert(isPlanToolEnabled(s));
  assert(isUpdateCheckEnabled(s));
});

test("default skillHub settings", () => {
  const s = defaultSettings();
  assertEquals(s.skillHub!.defaultMarket, "skillhub.cn");
  assertEquals(s.skillHub!.defaultInstallScope, "project");
  assertEquals(s.skillHub!.officialHandles, ["user_0064faa7"]);
});

test("getProviderConfig and getModelConfig", () => {
  const s = defaultSettings();
  assertEquals(
    getProviderConfig(s, "deepseek-openai")!.api,
    "openai-responses",
  );
  assertEquals(getProviderConfig(s, "nonexistent"), undefined);
  const mc = getModelConfig(s, "deepseek-openai", "deepseek-flash");
  assertEquals(mc!.name, "DeepSeek Flash");
  assertEquals(getModelConfig(s, "deepseek-openai", "nonexistent"), undefined);
  assertEquals(getModelConfig(s, "nonexistent", "model"), undefined);
});

test("moark model maxTokens table", () => {
  const s = defaultSettings();
  const want: Record<string, number> = {
    "deepseek-v4.1-flash-1214": 0,
    "deepseek-v4.1-flash-1017": 0,
    "deepseek-v4.1-flash": 0,
    "hy4-flash": 0,
    hy4: 0,
    "Qwen4-Max": 0,
    "qwen4-35b-a3b": 65536,
    "qwen3.8-flash": 0,
    "qwen3.8-max": 0,
    "glm-5.3-flash": 131072,
    "glm-5.3": 131072,
    "glm-5.4": 131072,
    "MiniMax-M4": 262144,
    "MiniMax-M3.1-Flash": 0,
    "step-3.7-flash": 16384,
    "step-5": 65536,
    auto: 0,
    "deepseek-v4-flash": 384000,
    "deepseek-v4-flash-0731": 0,
    "deepseek-v4-pro": 384000,
    "deepseek-v4-pro-0813": 0,
    "ernie-5.0-thinking": 65536,
    "gemma-4-26b-a4b-it": 32768,
    "glm-5": 32768,
    "glm-5.1": 131072,
    "kimi-k2.5": 262144,
    "kimi-k2.6": 262144,
    "kimi-k2.7-code": 262144,
    "kimi-k3": 262144,
    "kimi-k3.1-pro": 262144,
    "kimi-k3.1-pro-highspeed": 262144,
    "mimo-v2.5-pro": 131072,
    "mimo-v2.6-pro-ultraspeed": 131072,
    "minimax-m2.7": 131072,
    "minimax-m3": 128000,
    "qwen3.5-flash": 65536,
    "qwen3.6-flash": 65536,
    "qwen3.6-plus": 65536,
    "qwen3.7-max": 65536,
    "qwen3.7-plus": 65536,
    "qwen3.8-27b": 0,
    "qwen3.8-max-0902": 131072,
    "qwen3.8-omni-flash": 131072,
  };
  const moark = s.providers!["moark"];
  assertEquals(moark.maxImagesPerRequest, 5);
  assertEquals(moark.models.length, Object.keys(want).length);
  for (const model of moark.models) {
    assert(model.id in want, `unexpected moark model ${model.id}`);
    assertEquals(model.maxTokens ?? 0, want[model.id], `moark ${model.id}`);
  }
});

test("moark deepseek-v4.1-flash defaults", () => {
  const s = defaultSettings();
  assertEquals(s.providers!["moark"].models[0].id, "deepseek-v4.1-flash-1214");
  for (const [id, name] of [
    ["deepseek-v4.1-flash-1214", "DeepSeek-V4.1-Flash-1214"],
    ["deepseek-v4.1-flash-1017", "DeepSeek-V4.1-Flash-1017"],
    ["deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"],
  ]) {
    const model = getModelConfig(s, "moark", id);
    assert(model, `moark missing ${id}`);
    assertEquals(model.name, name);
    assert(model.reasoning && model.contextWindow === 1000000);
    assertEquals(model.input, ["text", "image"]);
    assertEquals(model.maxTokens, undefined);
  }
});

test("moark qwen3.8-27b defaults", () => {
  const s = defaultSettings();
  const model = getModelConfig(s, "moark", "qwen3.8-27b");
  assert(model, `moark missing qwen3.8-27b`);
  assert(model.reasoning && model.contextWindow === 1000000);
  assertEquals(model.input, ["text", "image", "video"]);
  assertEquals(model.maxTokens, undefined);
  assert(!modelMaxTokensWasSet(model));
});

test("moark qwen3.8-omni-flash defaults", () => {
  const s = defaultSettings();
  const model = getModelConfig(s, "moark", "qwen3.8-omni-flash");
  assert(model, `moark missing qwen3.8-omni-flash`);
  assert(model.reasoning && model.contextWindow === 1000000);
  assertEquals(model.input, ["text", "image", "audio", "video"]);
  assertEquals(model.maxTokens, 131072);
});

test("xiaomi mimo-v2.6, bai channel, and model ordering", () => {
  const s = defaultSettings();
  assertEquals(
    s.providers!["xiaomi"].models.map((m) => m.id),
    ["mimo-v2.6-flash", "mimo-v2.6-pro"],
  );
  for (const id of ["mimo-v2.6-pro", "mimo-v2.6-flash"]) {
    const model = getModelConfig(s, "xiaomi", id);
    assert(model, `xiaomi missing ${id}`);
    assert(model.reasoning && model.contextWindow === 1048576);
    assertEquals(model.maxTokens, 131072);
    assertEquals(model.input, ["text", "image"]);
  }

  const bai = s.providers!["bai"];
  assert(bai, "missing provider bai");
  assertEquals(bai.vendor, "bai");
  assertEquals(bai.baseUrl, "https://api.b.ai/v1");
  assertEquals(bai.api, "openai-chat");
  assertEquals(bai.models[0].id, "minimax-m3");

  const agentPlan = s.providers!["volcengine-agentplan"].models.map(
    (m) => m.id,
  );
  assertEquals(
    agentPlan[agentPlan.indexOf("deepseek-v4-flash") + 1],
    "deepseek-v4.1-flash",
  );
});

test("volcengine plan models use shared maxTokens", () => {
  const s = defaultSettings();
  for (const providerName of [
    "volcengine-agentplan",
    "volcengine-codingplan",
  ]) {
    const p = s.providers![providerName];
    assert(p, `missing ${providerName}`);
    for (const model of p.models) {
      if (
        model.id === "glm-5.3" ||
        model.id === "glm-5.3-flash" ||
        model.id === "glm-5.4"
      ) {
        assertEquals(model.maxTokens ?? 0, 0, `${providerName} ${model.id}`);
        continue;
      }
      assertEquals(model.maxTokens ?? 0, 100000, `${providerName} ${model.id}`);
    }
  }
});

test("authored setting round trip", () => {
  const data = marshalSettings({ authored: true });
  assert(data !== "{}");
  JSON.parse(data);
  assert(parseSettings({}, data).authored === true);

  const disabled = marshalSettings({});
  assert(!disabled.includes('"authored"'));
  assert(!disabled.includes('"maintenance"'));
  assert(!disabled.includes('"skills"'));
});

test("resolveKey and resolveKeyValue", () => {
  const s = defaultSettings();
  nodeRuntime.env.set("OPENSAC_TEST_KEY", "secret-value");
  try {
    const derived = {
      ...s,
      providers: {
        test: { api: "openai-chat", models: [], apiKey: "${OPENSAC_TEST_KEY}" },
      },
    };
    assertEquals(resolveKey(derived, "test"), "secret-value");

    // provider name derivation: "my-provider" -> MY_PROVIDER_API_KEY
    nodeRuntime.env.set("MY_PROVIDER_API_KEY", "derived-key");
    assertEquals(resolveKey({ providers: {} }, "my-provider"), "derived-key");
    nodeRuntime.env.delete("MY_PROVIDER_API_KEY");

    assertEquals(resolveKeyValue("${NOPE_UNSET}"), "${NOPE_UNSET}");
    assertEquals(resolveKeyValue("plain"), "plain");
    assertEquals(resolveKeyValue("!echo hi"), "!echo hi"); // shell opt-in disabled
  } finally {
    nodeRuntime.env.delete("OPENSAC_TEST_KEY");
  }
});

test("resolveProviderHeaders falls back to built-in preset", () => {
  const s = defaultSettings();
  const headers = resolveProviderHeaders(s, "kimi-coding");
  assertEquals(headers!["User-Agent"], "opencode/1.17.18");
});

test("normalizeSamplingPtr", () => {
  assertEquals(normalizeSamplingPtr(undefined), undefined);
  assertEquals(normalizeSamplingPtr(0), undefined);
  assertEquals(normalizeSamplingPtr(0.5), 0.5);
});

test("getShell/getSessionDir/getGlobalSkillsDir", () => {
  const s = defaultSettings();
  assertEquals(getShell({ ...s, shellPath: "/bin/custom" }), "/bin/custom");
  assertEquals(
    getSessionDir({ ...s, sessionDir: "/tmp/sessions" }),
    "/tmp/sessions",
  );
  assertEquals(
    getGlobalSkillsDir({ ...s, skillsDir: "/tmp/skills" }),
    "/tmp/skills",
  );
});

test("toolExecution defaults and effective values", () => {
  const s = defaultSettings();
  assertEquals(s.toolExecution, { mode: "parallel", maxConcurrency: 10 });
  assertEquals(toolExecutionEffectiveMode({}), "parallel");
  assertEquals(
    toolExecutionEffectiveMode({ mode: "sequential" }),
    "sequential",
  );
  assertEquals(toolExecutionEffectiveMaxConcurrency({}), 10);
  assertEquals(toolExecutionEffectiveMaxConcurrency({ maxConcurrency: 4 }), 4);
});

test("skillsDisabled is null-safe and copies", () => {
  assertEquals(skillsDisabled(undefined), undefined);
  assertEquals(skillsDisabled({}), undefined);
  const s = { skills: { disabled: ["gen-skill"] } };
  const got = skillsDisabled(s)!;
  got[0] = "mutated";
  assertEquals(s.skills.disabled[0], "gen-skill");
});

test("mergeModelConfigs keeps builtin-only models", () => {
  const builtin: ModelConfig[] = [
    { id: "a", name: "A", contextWindow: 100 },
    { id: "b", name: "B" },
  ];
  const runtime: ModelConfig[] = [{ id: "b", name: "B-runtime" }];
  const merged = mergeModelConfigs(builtin, runtime);
  assertEquals(
    merged.map((m) => m.id),
    ["b", "a"],
  );
  assertEquals(merged[0].name, "B-runtime");
});

test("resolveModelConfig tracks explicit zero maxTokens", () => {
  const s = defaultSettings();
  // Explicit zero in project overrides the built-in maxTokens.
  const runtime = parseSettings(s, {
    providers: {
      "deepseek-openai": {
        models: [{ id: "deepseek-v4-flash", maxTokens: 0 }],
      },
    },
  });
  const resolved = resolveModelConfig(
    "deepseek-openai",
    "deepseek-v4-flash",
    runtime,
  )!;
  assertEquals(resolved.maxTokens, 0);
  assert(modelMaxTokensWasSet(resolved));

  const mc: ModelConfig = { id: "x", name: "X" };
  setModelMaxTokens(mc, 123);
  assert(modelMaxTokensWasSet(mc));
  assertEquals(mc.maxTokens, 123);
});

// ── file-level behavior ──────────────────────────────────────────────────────

test("loadGlobalSettingsSparse does not expand defaults", () => {
  withConfigDir((tmp) => {
    const p = path.join(tmp, "config", "settings.json");
    nodeRuntime.mkdirSync(path.dirname(p), { recursive: true });
    nodeRuntime.writeTextFileSync(
      p,
      JSON.stringify({
        providers: {
          xiaomi: {
            api: "openai-chat",
            baseUrl: "https://x.test",
            models: [{ id: "m" }],
          },
        },
        defaultProvider: "xiaomi",
        defaultModel: "m",
      }),
    );
    const s = loadGlobalSettingsSparse();
    assertEquals(Object.keys(s.providers!), ["xiaomi"]);
    assert(!s.providers!["openai"]);
    assert(!s.providers!["deepseek-openai"]);
  });
});

test("saveGlobalSettingsPatch preserves sparse file", () => {
  withConfigDir((tmp) => {
    const p = path.join(tmp, "config", "settings.json");
    nodeRuntime.mkdirSync(path.dirname(p), { recursive: true });
    nodeRuntime.writeTextFileSync(
      p,
      JSON.stringify({
        providers: {
          xiaomi: {
            api: "openai-chat",
            baseUrl: "https://x.test",
            models: [{ id: "m" }],
          },
        },
        defaultProvider: "xiaomi",
        maxOutputTokens: 4096,
      }),
    );
    saveGlobalSettingsPatch({ defaultMode: "yolo" });
    const text = nodeRuntime.readTextFileSync(p);
    for (const want of [
      `"defaultMode": "yolo"`,
      `"defaultProvider": "xiaomi"`,
      `"xiaomi"`,
    ]) {
      assert(text.includes(want), `missing ${want}`);
    }
    for (const unexpected of [
      `"deepseek-openai"`,
      `"statusLine"`,
      `"contextFiles"`,
      `"compaction"`,
      `"sandbox"`,
      `"maxOutputTokens"`,
    ]) {
      assert(!text.includes(unexpected), `unexpected ${unexpected}`);
    }
  });
});

test("loadSettingsWithMeta creates sparse default file", () => {
  withConfigDir((tmp) => {
    const project = path.join(tmp, "project");
    nodeRuntime.mkdirSync(project, { recursive: true });
    nodeRuntime.chdir(project);
    const { settings, meta } = loadSettingsWithMeta();
    assert(meta.createdGlobalConfig);
    assert(settings.providers!["deepseek-openai"]);
    const text = nodeRuntime.readTextFileSync(globalSettingsPath());
    for (const unexpected of [
      `"providers"`,
      `"anthropic"`,
      `"google-gemini"`,
      `"xiaomi"`,
    ]) {
      assert(!text.includes(unexpected), `unexpected ${unexpected}`);
    }
    for (const want of [
      `"defaultProvider": "deepseek-openai"`,
      `"defaultModel": "deepseek-flash"`,
      `"defaultMode": "yolo"`,
      `"statusLine"`,
      `"webSearch"`,
      `"contextFiles"`,
      `"compaction"`,
      `"sandbox"`,
      `"sessionDir"`,
      `"theme": "dark"`,
      `"retry"`,
      `"maxRetries": 5`,
      `"baseDelayMs": 3000`,
      `"approval"`,
      `"aiAutoReview": true`,
      `"confirmBeforeWrite": false`,
    ]) {
      assert(text.includes(want), `missing ${want}`);
    }
  });
});

test("ResolveProviderConfigMergesRequestDefaults", () => {
  const s = defaultSettings();
  s.providers = {
    ...(s.providers ?? {}),
    "deepseek-anthropic": {
      models: [],
      stopSequences: ["END"],
      userId: "user-1",
      safetyCheck: "high",
      fieldSet: {
        stopSequences: true,
        userId: true,
        safetyCheck: true,
      },
    },
  };
  const pc = resolveProviderConfig("deepseek-anthropic", s);
  assertEquals(pc.stopSequences, ["END"]);
  assertEquals(pc.userId, "user-1");
  assertEquals(pc.safetyCheck, "high");
});

test("DeepSeekOfficialProviderCatalogs", () => {
  for (const id of ["deepseek-anthropic", "deepseek-openai"]) {
    const pc = defaultProviderConfig(id);
    assert(pc !== undefined);
    const models = pc!.models.map((m) => m.id);
    assertEquals(models, ["deepseek-flash", "deepseek-v4-pro"]);
    const flash = pc!.models[0];
    assert(flash.input?.includes("image") === true);
    assert(!pc!.models[1].input?.includes("image"));
  }
  assertEquals(
    defaultProviderConfig("deepseek-openai")?.api,
    "openai-responses",
  );
  assertEquals(
    defaultProviderConfig("deepseek-anthropic")?.api,
    "anthropic-messages",
  );
});

test("maintenance defaults and sparse patch", () => {
  const zero = marshalSettings({});
  assert(!zero.includes("maintenance"));

  const absent = parseSettings({}, "{}");
  assert(isAttachmentStorageReclaimEnabled(absent));

  const configured = parseSettings(
    {},
    `{"maintenance":{"reclaimAttachmentStorage":false,"storageReconcileSchedule":"  @every 6h  "}}`,
  );
  assert(!isAttachmentStorageReclaimEnabled(configured));
  assertEquals(
    configured.maintenance!.storageReconcileSchedule,
    "  @every 6h  ",
  );

  withConfigDir(() => {
    saveGlobalSettingsPatch({
      theme: "dark",
      maintenance: { reclaimAttachmentStorage: false },
    });
    const settings = loadGlobalSettingsOrDefault();
    assert(!isAttachmentStorageReclaimEnabled(settings));
    assertEquals(settings.theme, "dark");
    assertEquals(settings.maintenance!.storageReconcileSchedule, undefined);
  });
});

test("loadSettings project supports false and zero overrides", () => {
  withConfigDir((tmp) => {
    const project = path.join(tmp, "project");
    nodeRuntime.mkdirSync(project, { recursive: true });
    nodeRuntime.chdir(project);
    nodeRuntime.env.set("OPENSAC_DIR", path.join(tmp, "config2"));
    nodeRuntime.mkdirSync(path.dirname(projectSettingsPath()), {
      recursive: true,
    });
    nodeRuntime.writeTextFileSync(
      projectSettingsPath(),
      JSON.stringify({
        maxContextTokens: 0,
        webSearch: { model: "search-model" },
        contextFiles: { enabled: false },
        compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
      }),
    );
    const s = loadSettings();
    assertEquals(s.maxContextTokens, 0);
    assertEquals(s.webSearch!.model, "search-model");
    assertEquals(s.contextFiles!.enabled, false);
    assertEquals(s.compaction, {
      enabled: false,
      reserveTokens: 0,
      keepRecentTokens: 0,
      threshold: 0.65,
      targetRatio: 0.35,
      template: "auto",
    });
    assertEquals(s.retry, { enabled: false, maxRetries: 0, baseDelayMs: 0 });
  });
});

test("skills sparse round trip", () => {
  withConfigDir(() => {
    assert(!marshalSettings({}).includes("skills"));
    assertEquals(skillsDisabled(undefined), undefined);
    assertEquals(skillsDisabled({}), undefined);

    saveGlobalSettingsPatch({ skills: { disabled: ["gen-skill"] } });
    const sparse = loadGlobalSettingsSparse();
    assertEquals(skillsDisabled(sparse), ["gen-skill"]);
    const effective = loadSettings();
    assertEquals(skillsDisabled(effective), ["gen-skill"]);

    saveGlobalSettingsPatch({ skills: null });
    const raw = JSON.parse(nodeRuntime.readTextFileSync(globalSettingsPath()));
    assert(!("skills" in raw));
  });
});

test("loadSettingsFor applies env overrides and project settings", () => {
  withConfigDir((tmp) => {
    const project = path.join(tmp, "proj");
    nodeRuntime.mkdirSync(path.join(project, ".opensac"), { recursive: true });
    nodeRuntime.writeTextFileSync(
      path.join(project, ".opensac", "settings.json"),
      JSON.stringify({ theme: "light", defaultModel: "proj-model" }),
    );
    nodeRuntime.env.set("VIBECODING_PROVIDER", "proj-provider");
    try {
      const s = loadSettingsFor(project);
      assertEquals(s.theme, "light");
      assertEquals(s.defaultModel, "proj-model");
      assertEquals(s.defaultProvider, "proj-provider");
    } finally {
      nodeRuntime.env.delete("VIBECODING_PROVIDER");
    }
  });
});

test("project settings cannot change the global approval reviewer", () => {
  withConfigDir((tmp) => {
    const project = path.join(tmp, "proj");
    nodeRuntime.mkdirSync(path.join(project, ".opensac"), { recursive: true });
    const configDir = path.join(tmp, "config");
    nodeRuntime.mkdirSync(configDir, { recursive: true });
    nodeRuntime.writeTextFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ approval: { aiAutoReview: false } }),
    );
    nodeRuntime.writeTextFileSync(
      path.join(project, ".opensac", "settings.json"),
      JSON.stringify({ approval: { aiAutoReview: true } }),
    );
    assertEquals(loadSettingsFor(project).approval?.aiAutoReview, false);
    const prev = nodeRuntime.cwd();
    nodeRuntime.chdir(project);
    try {
      assertEquals(
        loadSettingsWithMeta().settings.approval?.aiAutoReview,
        false,
      );
    } finally {
      nodeRuntime.chdir(prev);
    }
  });
});

test("isProjectDir", () => {
  const tmp = nodeRuntime.makeTempDirSync({ prefix: "proj-" });
  assertEquals(isProjectDir(""), false);
  assertEquals(isProjectDir(path.join(tmp, "missing")), false);
  assertEquals(isProjectDir(tmp), false);
  nodeRuntime.mkdirSync(path.join(tmp, "go.mod"));
  assertEquals(isProjectDir(tmp), true);
});

test("effective image generation fills provider defaults", () => {
  const s = defaultSettings();
  const cfg = effectiveImageGeneration(s);
  assertEquals(cfg.provider, "openai");
  assertEquals(cfg.model, "gpt-image-1");
  assert(isWebSearchEnabled({ webSearch: { enabled: true } }));
  assert(!isWebSearchEnabled(s));
});

test("defaultProviderConfig returns a copy", () => {
  const a = defaultProviderConfig("openai")!;
  a.baseUrl = "mutated";
  const b = defaultProviderConfig("openai")!;
  assertEquals(b.baseUrl, "https://api.openai.com/v1");
  assertEquals(defaultProviderConfig("nope"), undefined);
});

test("parseSettings merges nested objects field-by-field", () => {
  const base = defaultSettings();
  const merged = parseSettings(base, `{"webSearch":{"model":"m"}}`);
  assertEquals(merged.webSearch!.model, "m");
  assertEquals(merged.webSearch!.provider, "openai");
  assertEquals(merged.webSearch!.providerType, "openai-responses");
});

test("saveGlobalSettingsPatch rejects invalid existing json", () => {
  withConfigDir((tmp) => {
    const p = path.join(tmp, "config", "settings.json");
    nodeRuntime.mkdirSync(path.dirname(p), { recursive: true });
    nodeRuntime.writeTextFileSync(p, "{not json");
    assertThrows(() => saveGlobalSettingsPatch({ theme: "dark" }));
  });
});

test("recordModelCompatFallback persists compat and keeps siblings sparse", () => {
  withConfigDir(() => {
    recordModelCompatFallback("moark", "glm-5", {
      thinkingFormat: "thinking-only",
      supportsReasoningEffort: false,
    });
    const loaded = loadGlobalSettingsOrDefault();
    const model = getModelConfig(loaded, "moark", "glm-5");
    assertEquals(model?.compat?.thinkingFormat, "thinking-only");
    assertEquals(model?.compat?.supportsReasoningEffort, false);
    // The built-in metadata survives the write.
    assertEquals(model?.contextWindow, 200000);
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(globalSettingsPath()),
    ) as Record<string, unknown>;
    const providers = raw["providers"] as Record<
      string,
      Record<string, unknown>
    >;
    assertEquals(Object.keys(providers), ["moark"]);
    // Existing sibling provider fields are preserved and unrelated providers
    // are not materialized into settings.json.
    const entry = providers["moark"];
    assert(!("api" in entry));
    assert(!("openai" in providers));
  });
});

test("appearance selection is a sparse settings.json scalar", () => {
  withConfigDir(() => {
    saveGlobalSettingsPatch({ theme: "dark", appearance: "acme.aurora" });
    let raw = JSON.parse(
      nodeRuntime.readTextFileSync(globalSettingsPath()),
    ) as Record<string, unknown>;
    assertEquals(raw["appearance"], "acme.aurora");
    assertEquals(raw["theme"], "dark");
    saveGlobalSettingsPatch({ appearance: null });
    raw = JSON.parse(
      nodeRuntime.readTextFileSync(globalSettingsPath()),
    ) as Record<string, unknown>;
    assert(!("appearance" in raw), "clearing removes the sparse key");
    assertEquals(raw["theme"], "dark");

    const parsed = parseSettings(
      defaultSettings(),
      JSON.stringify({ appearance: "acme.aurora" }),
    );
    assertEquals(parsed.appearance, "acme.aurora");
    const serialized = JSON.parse(marshalSettings(parsed)) as Record<
      string,
      unknown
    >;
    assertEquals(serialized["appearance"], "acme.aurora");
  });
});

test("dshMarket settings round-trip sparsely", () => {
  withConfigDir(() => {
    saveGlobalSettingsPatch({
      dshMarket: {
        enabled: true,
        catalogUrl: "https://example.test/plugins.json",
        catalogFile: "/tmp/plugins.json",
      },
    });
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(globalSettingsPath()),
    ) as Record<string, unknown>;
    assertEquals(raw["dshMarket"], {
      enabled: true,
      catalogUrl: "https://example.test/plugins.json",
      catalogFile: "/tmp/plugins.json",
    });
    const parsed = parseSettings(
      defaultSettings(),
      JSON.stringify({
        dshMarket: {
          enabled: false,
          catalogFile: "/tmp/local-plugins.json",
        },
      }),
    );
    assertEquals(parsed.dshMarket, {
      enabled: false,
      catalogFile: "/tmp/local-plugins.json",
    });
    const serialized = JSON.parse(marshalSettings(parsed)) as Record<
      string,
      unknown
    >;
    assertEquals(serialized["dshMarket"], {
      enabled: false,
      catalogFile: "/tmp/local-plugins.json",
    });
  });
});

test("legacy global settings without aiAutoReview keep manual approval", () => {
  withConfigDir((tmp) => {
    const p = path.join(tmp, "config", "settings.json");
    nodeRuntime.mkdirSync(path.dirname(p), { recursive: true });
    nodeRuntime.writeTextFileSync(p, JSON.stringify({ approval: {} }));
    assertEquals(loadSettingsFor(".").approval?.aiAutoReview, false);
    assertEquals(loadGlobalSettingsOrDefault().approval?.aiAutoReview, false);
  });
});
