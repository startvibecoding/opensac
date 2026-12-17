// End-to-end tests for the WebUI management surface (W4).
//
// The load-bearing claim of this slice is that a browser front end can drive the
// Core's session and settings planes through the same protocol the TUI and ACP
// use, and that what it reads back is the Core's own projection — so these tests
// run the WebUI's own client (plain `fetch` plus one WebSocket, no `src/` import)
// against a real Core runtime host and a real HTTP server.
//
// The attachment plane is covered here too: an upload, a listing, and a read-back
// all travel the Core's own `attachment.*` methods, so the browser never learns
// a storage path.
//
// What is proved here: a session created and prompted from the browser shows up
// in the persisted list with its durable conversation, the list can open and
// delete through the Core's lifecycle, the settings document round-trips as a
// sparse patch, and the plugin projection reports the Runtime's own door.

import { assertEquals, assert } from "../../src/compat/assert.ts";
import { join } from "../../src/compat/path.ts";
import { fromFileUrl } from "../../src/compat/path.ts";
import { runtime as nodeRuntime } from "../../src/platform/runtime.ts";
import { defaultSettings, type Settings } from "../../src/config/settings.ts";
import { type Provider } from "../../src/provider/provider.ts";
import {
  type ChatParams,
  type Model,
  type StreamEvent,
  streamDone,
  streamStart,
  streamTextDelta,
} from "../../src/provider/types.ts";
import { CoreEventStream } from "../../src/core/event_stream.ts";
import {
  createCoreRuntimeHost,
  createProductionCoreExtensionHandler,
  createProductionCoreRuntimeDependencies,
} from "../../src/core/runtime_host.ts";
import { CoreServer, type CoreServerHandle } from "../../src/core/server.ts";
import { type CoreRuntimeHost } from "../../src/core/runtime.ts";
import { SOURCE_ACP } from "../../src/agentruntime/source.ts";
import {
  testWithIsolatedConfig as test,
  withIsolatedConfig,
} from "../../src/test_helpers.ts";
import { CoreClient } from "./core-client.ts";
import { createPluginHostProvider } from "../../src/agentruntime/plugin/bootstrap.ts";
import { createAppearanceController } from "../../src/agentruntime/plugin/appearance_controller.ts";
import { installPluginPackage } from "../../src/agentruntime/plugin/management.ts";
import { SessionListStore } from "./session-store.ts";
import { AttachmentStore } from "./attachment-store.ts";
import { SettingsStore } from "./settings-store.ts";
import { ConversationStore, transportFromClient } from "./store.ts";
import { ConversationHub } from "./conversation-hub.ts";

/** A model the scripted provider advertises. */
function scriptedModel(): Model {
  return {
    id: "scripted-model",
    name: "Scripted",
    provider: "scripted",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

/** Replays one short answer per chat call. */
class ScriptedProvider implements Provider {
  readonly #model = scriptedModel();
  readonly #gate: Promise<void> | undefined;
  calls = 0;
  started = 0;

  constructor(gate?: Promise<void>) {
    this.#gate = gate;
  }

  async *chat(_params: ChatParams): AsyncGenerator<StreamEvent> {
    this.calls++;
    const answer = this.calls;
    this.started++;
    yield { type: streamStart };
    if (this.#gate !== undefined) await this.#gate;
    yield { type: streamTextDelta, textDelta: `answer ${answer}` };
    yield { type: streamDone, stopReason: "stop" };
  }

  name(): string {
    return "scripted";
  }

  api(): string {
    return "mock";
  }

  models(): Model[] {
    return [this.#model];
  }

  getModel(id: string): Model | undefined {
    return id === this.#model.id ? this.#model : undefined;
  }
}

/**
 * Writes the global settings file one scripted Core reads.
 *
 * The Core's settings and catalog projections read the document from disk (the
 * effective document is a file fact, not a host argument), so a test that wants
 * them to agree with the host must put the document on disk first.
 */
function writeScriptedSettings(configDir: string, workDir: string): Settings {
  const settings = defaultSettings();
  settings.sessionDir = join(workDir, "sessions");
  settings.defaultProvider = "scripted";
  settings.defaultModel = scriptedModel().id;
  settings.providers = {
    scripted: {
      api: "mock",
      models: [{ id: scriptedModel().id, name: "Scripted" }],
    },
  };
  nodeRuntime.writeTextFileSync(
    join(configDir, "settings.json"),
    `${JSON.stringify(
      {
        sessionDir: settings.sessionDir,
        defaultProvider: settings.defaultProvider,
        defaultModel: settings.defaultModel,
        providers: settings.providers,
      },
      null,
      2,
    )}\n`,
  );
  return settings;
}

/** Waits until one condition holds, or fails the test. */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 8000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** One started Core: its host, its event stream, and its HTTP handle. */
interface StartedCore {
  host: CoreRuntimeHost;
  client: CoreClient;
  stop(): Promise<void>;
}

async function startCore(
  workDir: string,
  provider: ScriptedProvider = new ScriptedProvider(),
): Promise<StartedCore> {
  const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
  const settings = writeScriptedSettings(configDir, workDir);
  const events = new CoreEventStream();
  const pluginHostProvider = createPluginHostProvider({ workDir, settings });
  const appearanceController = createAppearanceController({
    settings,
    pluginHost: pluginHostProvider,
  });
  const host = await createCoreRuntimeHost({
    source: SOURCE_ACP,
    workDir,
    settings,
    providerName: "scripted",
    modelID: scriptedModel().id,
    dependencies: createProductionCoreRuntimeDependencies(
      settings,
      () => ({
        provider,
        model: provider.models()[0],
      }),
      pluginHostProvider,
    ),
    // The host's own events must reach the Core's event stream, exactly like the
    // production `opensac core` wires it, or the browser's replay and live socket
    // would both be empty.
    eventSink: (event) => events.publish(event),
    // The extension surface is what the production `opensac core` wires, so the
    // plugin projection under test is the one a real Core answers with.
    extension: createProductionCoreExtensionHandler(settings, {
      pluginProjection: async () => (await host.plugins?.()) ?? [],
      appearanceController,
    }),
  });
  const handle: CoreServerHandle = await new CoreServer({
    config: { host: "127.0.0.1", port: 0, auth: false, passwords: [] },
    version: "0.1.0-webui-management-test",
    protocolVersion: 7,
    events,
    runtime: host,
  }).start();
  return {
    host,
    client: new CoreClient({
      baseUrl: handle.url,
      clientId: "webui-management-e2e",
    }),
    stop: async () => {
      await handle.stop();
      await host.close();
      await pluginHostProvider.close();
    },
  };
}

test("a browser drives the Core's session and settings planes", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-management-",
    });
    try {
      const core = await startCore(workDir);
      try {
        const sessions = new SessionListStore({
          transport: core.client,
          workDir,
        });
        await sessions.refresh();
        // Nothing persisted yet: a brand-new conversation is not a row.
        assertEquals(sessions.getState().rows, []);

        // The conversation store creates the session and runs one prompt
        // through the ordinary Core protocol.
        const conversation = new ConversationStore({
          transport: transportFromClient(core.client),
          workDir,
        });
        await conversation.open();
        const sessionId = conversation.getState().sessionId;
        assert(sessionId !== "", "the Core must mint a session identity");
        await conversation.send("hello there");
        await waitFor(
          () => conversation.getState().phase === "finished",
          "the run to finish",
        );

        // The session is now persisted, with the durable conversation the Core
        // owns — which is what a resumed tab reprints.
        await sessions.refresh();
        assertEquals(
          sessions.getState().rows.map((row) => row.sessionId),
          [sessionId],
        );
        const turns = await core.client.transcript(sessionId);
        assertEquals(
          turns.map((turn) => [turn.role, turn.text]),
          [
            ["user", "hello there"],
            ["assistant", "answer 1"],
          ],
        );

        // Resuming it binds the identity and reprints the same turns.
        await conversation.resume(sessionId);
        assertEquals(conversation.getState().sessionId, sessionId);
        assertEquals(
          conversation.getState().transcript.rows.map((row) => row.text),
          ["hello there", "answer 1"],
        );

        // The settings document is read, patched sparsely, and re-projected.
        const settings = new SettingsStore({
          transport: core.client,
          workDir,
        });
        await settings.load();
        assertEquals(settings.getState().document.defaultProvider, "scripted");
        // The catalog lists every provider the Core knows, defaults included;
        // the configured one is the one this Core actually runs.
        const scripted = settings
          .getState()
          .providers.find((entry) => entry.id === "scripted");
        assertEquals(scripted?.configured, true);
        assertEquals(
          scripted?.models.map((model) => model.id),
          [scriptedModel().id],
        );
        await settings.selectMode("plan");
        assertEquals(settings.getState().document.defaultMode, "plan");
        // The Core owns the file: the sparse patch must not drop siblings.
        assertEquals(
          settings.getState().document.defaultProvider,
          "scripted",
          "a mode patch must not clear the provider",
        );

        // The plugin projection answers with the Runtime's own door. No package
        // is installed in this isolated config directory, so every row is a
        // built-in: those are the capabilities this build compiles in, and a
        // projection that omitted them described a plugin system nobody ran.
        const projected = await core.client.plugins();
        assert(
          projected.length > 0,
          "the built-in layer must be projected even with no packages",
        );
        assertEquals(
          projected.every((plugin) => plugin.source === "builtin"),
          true,
        );
        assert(
          projected.some((plugin) => plugin.id === "builtin:core-tools"),
          "the always-installed core tool set is a built-in",
        );
        const providers = projected.find(
          (plugin) => plugin.id === "builtin:providers",
        );
        assert(
          providers !== undefined,
          "default providers must be one built-in",
        );
        assertEquals(providers.enabled, true);
        assertEquals(providers.contributes, ["providers"]);
        const cron = projected.find((plugin) => plugin.id === "builtin:cron");
        assert(cron !== undefined, "cron must be one built-in plugin");
        assertEquals(cron.enabled, true);
        assertEquals(cron.contributes, ["cron"]);
        const context = projected.find(
          (plugin) => plugin.id === "builtin:context-files",
        );
        assert(
          context !== undefined,
          "context files must be one built-in plugin",
        );
        assertEquals(context.enabled, true);
        assertEquals(context.contributes, ["context"]);

        // Deleting the session is the Core's lifecycle, and the list follows.
        await sessions.remove(sessionId);
        assertEquals(sessions.getState().rows, []);
        await assertRejects(() => core.client.transcript(sessionId), Error);
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a browser stages a file and sends it with the prompt", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-input-",
    });
    try {
      const core = await startCore(workDir);
      try {
        const conversation = new ConversationStore({
          transport: transportFromClient(core.client),
          workDir,
        });
        // The store opens the Core session, materializes the bytes through
        // `input.prepare`, and keeps only the opaque reference.
        await conversation.attach({
          name: "note.txt",
          mediaType: "text/plain",
          contentBase64: "aGVsbG8=",
        });
        const sessionId = conversation.getState().sessionId;
        assert(sessionId !== "", "the Core must mint a session identity");
        assertEquals(conversation.getState().attachments.length, 1);

        await conversation.send("read this");
        await waitFor(
          () => conversation.getState().phase === "finished",
          "the run to finish",
        );
        // The staged resource was accepted with the prompt, so it is no longer
        // pending; the durable turn carries the user's text.
        assertEquals(conversation.getState().attachments, []);
        const turns = await core.client.transcript(sessionId);
        assertEquals(turns[0]?.role, "user");
        assert(
          (turns[0]?.text ?? "").includes("read this"),
          `unexpected user turn: ${turns[0]?.text}`,
        );
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a plugin installed and trusted is projected to the browser", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-plugin-",
    });
    try {
      const configDir = nodeRuntime.env.get("OPENSAC_DIR") ?? "";
      const pluginDir = join(configDir, "plugins", "acme.search");
      nodeRuntime.mkdirSync(pluginDir, { recursive: true });
      nodeRuntime.writeTextFileSync(
        join(pluginDir, "package.json"),
        `${JSON.stringify(
          {
            name: "@acme/opensac-search",
            version: "1.0.0",
            type: "module",
            opensac: {
              id: "acme.search",
              entry: "./plugin.ts",
              apiVersion: 1,
              contributes: ["tools"],
            },
          },
          null,
          2,
        )}\n`,
      );
      nodeRuntime.writeTextFileSync(
        join(pluginDir, "plugin.ts"),
        ["export function register() {}", ""].join("\n"),
      );
      const core = await startCore(workDir);
      try {
        // The projection carries the built-in layer plus discovery: the
        // package is visible to the user but never loaded until trusted, and
        // the built-ins are always there because this build compiles them in.
        const untrusted = await core.client.plugins();
        const packageRow = untrusted.find(
          (plugin) => plugin.id === "acme.search",
        );
        assertEquals(packageRow?.trusted, false);
        assertEquals(packageRow?.loaded, false);
        assert(
          untrusted.some((plugin) => plugin.source === "builtin"),
          "the built-in layer is projected alongside packages",
        );

        const { trustPlugin } =
          await import("../../src/agentruntime/plugin/trust.ts");
        trustPlugin("acme.search", "global");
        // A resident session opens the plugin door, so the trusted package is
        // projected as loaded — the same host the Runtime builds agents with.
        const conversation = new ConversationStore({
          transport: transportFromClient(core.client),
          workDir,
        });
        await conversation.open();
        await conversation.send("hello");
        await waitFor(
          () => conversation.getState().phase === "finished",
          "the run to finish",
        );
        const trusted = await core.client.plugins();
        const loadedPackage = trusted.find(
          (plugin) => plugin.id === "acme.search",
        );
        assertEquals(loadedPackage?.trusted, true);
        assertEquals(loadedPackage?.loaded, true);
        assertEquals(loadedPackage?.contributes, ["tools"]);
        // Built-ins stay present in the same projection and are never reported
        // as third-party packages.
        assertEquals(
          trusted.filter((plugin) => plugin.source === "builtin").length > 0,
          true,
        );
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("a browser uploads, lists, and reads back an attachment", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-attachments-",
    });
    try {
      const core = await startCore(workDir);
      try {
        // The session identity comes from the Core, exactly like every other
        // front-end surface: the browser never mints one.
        const conversation = new ConversationStore({
          transport: transportFromClient(core.client),
          workDir,
        });
        await conversation.open();
        const sessionId = conversation.getState().sessionId;
        assert(sessionId !== "", "the Core must mint a session identity");

        const attachments = new AttachmentStore({
          transport: core.client,
          runId: "run-attachments",
        });
        await attachments.open(sessionId);
        assertEquals(attachments.getState().rows, []);

        await attachments.upload({
          name: "notes.txt",
          type: "text/plain",
          size: 5,
          arrayBuffer: async () => new TextEncoder().encode("hello").buffer,
        });
        const rows = attachments.getState().rows;
        assertEquals(rows.length, 1);
        assertEquals(rows[0].filename, "notes.txt");
        assertEquals(rows[0].kind, "file");
        // The Runtime owns the stored copy: the row carries the canonical
        // identity and the lifecycle status, never a path.
        assert(rows[0].attachmentId !== "");
        assertEquals(rows[0].status, "accepted");
        assertEquals(rows[0].runId, "run-attachments");

        // Reading it back goes through the Core too, so the bytes the browser
        // downloads are the bytes the Runtime stored.
        const url = await attachments.download(rows[0].attachmentId);
        assert(url.startsWith("blob:"));
        const listed = await core.client.listAttachments(sessionId);
        assertEquals(
          listed.map((row) => [row.attachmentId, row.filename]),
          [[rows[0].attachmentId, "notes.txt"]],
        );

        // The attachment panel does not own a run identity; a session-level
        // browser upload with an empty runId is valid for the Core.
        const panelStore = new AttachmentStore({ transport: core.client });
        await panelStore.open(sessionId);
        await panelStore.upload({
          name: "panel.txt",
          type: "text/plain",
          size: 5,
          arrayBuffer: async () => new TextEncoder().encode("panel").buffer,
        });
        const panelRow = panelStore
          .getState()
          .rows.find((row) => row.filename === "panel.txt");
        assertEquals(panelRow?.runId, "");
        assertEquals(panelStore.getState().error, "");
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

/** Minimal rejection assertion kept local to this file's imports. */
async function assertRejects(
  fn: () => Promise<unknown>,
  _error: unknown,
): Promise<void> {
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true, "the call must be rejected");
}

test("a browser lists, selects, and fetches an appearance theme resource", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-appearance-",
    });
    const auroraSource = fromFileUrl(
      new URL("../../examples/plugins/appearance-aurora/", import.meta.url),
    );
    installPluginPackage(auroraSource);
    try {
      const core = await startCore(workDir);
      try {
        const settings = new SettingsStore({
          transport: core.client,
          workDir,
        });
        await settings.load();
        const appearance = settings.getState().appearance;
        assertEquals(appearance.available, true);
        assertEquals(
          appearance.themes.map((theme) => theme.id),
          ["acme.aurora"],
        );
        assertEquals(appearance.selectedId, "");
        assertEquals(appearance.themes[0]?.wallpaper?.bytes, 4559);

        await settings.selectAppearance("acme.aurora");
        assertEquals(settings.getState().appearance.selectedId, "acme.aurora");
        assertEquals(settings.getState().appearance.themes[0]?.selected, true);

        const wallpaper = await settings.loadWallpaper("acme.aurora");
        assertEquals(wallpaper.mediaType, "image/png");
        assert(wallpaper.contentBase64.length > 100);

        const raw = JSON.parse(
          nodeRuntime.readTextFileSync(
            join(nodeRuntime.env.get("OPENSAC_DIR") ?? "", "settings.json"),
          ),
        ) as Record<string, unknown>;
        assertEquals(raw["appearance"], "acme.aurora");

        await settings.selectAppearance(null);
        assertEquals(settings.getState().appearance.selectedId, "");
        const after = JSON.parse(
          nodeRuntime.readTextFileSync(
            join(nodeRuntime.env.get("OPENSAC_DIR") ?? "", "settings.json"),
          ),
        ) as Record<string, unknown>;
        assertEquals("appearance" in after, false);
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("built-in WebUI plugins' management calls round-trip through a real Core", async () => {
  await withIsolatedConfig(async () => {
    const workDir = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-builtin-management-",
    });
    const docsDir = join(workDir, "docs");
    await nodeRuntime.mkdir(docsDir, { recursive: true });
    try {
      const core = await startCore(workDir);
      try {
        const call = <T>(method: string, params?: Record<string, unknown>) =>
          core.client.call<T>(method, params);

        const createdCron = await call<{ job: { id: string } }>(
          "manage.cron.create",
          {
            name: "webui cron",
            prompt: "ping",
            schedule: "",
            mode: "yolo",
            enabled: true,
          },
        );
        const cronId = createdCron.job.id;
        assert(cronId !== "");
        const cronList = await call<{ jobs: Array<{ id: string }> }>(
          "manage.cron.list",
          {},
        );
        assert(cronList.jobs.some((job) => job.id === cronId));
        await call("manage.cron.update", { id: cronId, enabled: false });
        await call("manage.cron.remove", { id: cronId });

        const envSet = await call<{ variables: Array<{ name: string }> }>(
          "manage.env.patch",
          {
            set: [{ name: "OPENSAC_WEBUI_PLUGIN_TEST", value: "1" }],
            unset: [],
          },
        );
        assert(
          envSet.variables.some(
            (entry) => entry.name === "OPENSAC_WEBUI_PLUGIN_TEST",
          ),
        );
        await call("manage.env.patch", {
          set: [],
          unset: ["OPENSAC_WEBUI_PLUGIN_TEST"],
        });

        await call("manage.memory.put", {
          cwd: workDir,
          content: "# Plugin test memory\n",
        });
        const memory = await call<{ content: string }>("manage.memory.get", {
          cwd: workDir,
        });
        assert(memory.content.includes("Plugin test memory"));

        const skills = await call<{ skills: unknown[] }>("manage.skills.list", {
          cwd: workDir,
        });
        assert(Array.isArray(skills.skills));

        const mcp = await call<{ servers: Array<{ name: string }> }>(
          "manage.mcp.list",
          { scope: "global" },
        );
        assert(Array.isArray(mcp.servers));

        const createdBase = await call<{
          knowledgeBase: { id: string };
          status: string;
        }>("manage.knowledge-bases.create", {
          knowledgeBase: {
            name: "WebUI docs",
            rootDir: docsDir,
            preprocessProfile: "documents",
            provider: "",
            model: "",
            mode: "yolo",
            thinkingLevel: "",
            schedule: "manual",
            enabled: true,
          },
        });
        const baseId = createdBase.knowledgeBase.id;
        assert(baseId !== "");
        const bases = await call<{
          knowledgeBases: Array<{ knowledgeBase: { id: string } }>;
        }>("manage.knowledge-bases.list", {});
        assert(
          bases.knowledgeBases.some(
            (entry) => entry.knowledgeBase.id === baseId,
          ),
        );
        await call("manage.knowledge-bases.delete", { id: baseId });

        const stats = await call<{ sessions: number; runs: number }>(
          "manage.stats.summary",
          {},
        );
        assert(typeof stats.sessions === "number");
        const series = await call<{ points: unknown[] }>(
          "manage.stats.timeseries",
          { groupBy: "day" },
        );
        assert(Array.isArray(series.points));

        const skillhub = await call<{ defaultMarket: string }>(
          "manage.skillhub.get",
          {},
        );
        assert(skillhub.defaultMarket !== "");

        const providers = await call<{ providers: unknown[] }>(
          "manage.providers.list",
          {},
        );
        assert(Array.isArray(providers.providers));

        const catalog = await call<Array<{ id: string; api: string }>>(
          "model.catalog",
          {},
        );
        assert(
          catalog.some(
            (entry) =>
              typeof entry.id === "string" && typeof entry.api === "string",
          ),
        );
      } finally {
        await core.stop();
      }
    } finally {
      await nodeRuntime.remove(workDir, { recursive: true });
    }
  });
});

test("one browser runs sessions from two project workdirs concurrently", async () => {
  await withIsolatedConfig(async () => {
    const workDirA = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-multi-a-",
    });
    const workDirB = await nodeRuntime.makeTempDir({
      prefix: "opensac-webui-multi-b-",
    });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new ScriptedProvider(gate);
    const core = await startCore(workDirA, provider);
    const hub = new ConversationHub({
      transport: transportFromClient(core.client),
      workDir: workDirA,
    });
    try {
      const first = await hub.newConversation(workDirA);
      const second = await hub.newConversation(workDirB);
      assert(first !== undefined && second !== undefined);
      const project = await core.client.createProject("Project A");
      await core.client.setSessionMeta(first!, {
        projectId: project.id,
        pinned: true,
      });
      const listed = await core.client.listAllSessions();
      const rowFirst = listed.find((entry) => entry.sessionId === first);
      const rowSecond = listed.find((entry) => entry.sessionId === second);
      assert(rowFirst !== undefined && rowSecond !== undefined);
      assertEquals(rowFirst?.projectId, project.id);
      assertEquals(rowFirst?.pinned, true);
      assert(rowSecond?.workDir.includes("opensac-webui-multi-b-"));
      assertEquals(
        (await core.client.listProjects()).map((entry) => entry.name),
        ["Project A"],
      );

      const firstStore = hub.storeFor(first!)!;
      const secondStore = hub.storeFor(second!)!;
      const firstSend = firstStore.send("first task");
      const secondSend = secondStore.send("second task");
      await waitFor(
        () => provider.started === 2,
        "both session runs to start concurrently",
      );
      assertEquals(firstStore.getState().phase, "running");
      assertEquals(secondStore.getState().phase, "running");
      assert(hub.getState().runningSessionIds.includes(first!));
      assert(hub.getState().runningSessionIds.includes(second!));
      release();
      await Promise.all([firstSend, secondSend]);
      await waitFor(
        () =>
          firstStore.getState().phase === "finished" &&
          secondStore.getState().phase === "finished",
        "both session runs to finish",
      );
      assertEquals(hub.getState().runningSessionIds, []);
      const firstTranscript = await core.client.transcript(first!);
      const secondTranscript = await core.client.transcript(second!);
      assertEquals(
        firstTranscript.map((turn) => turn.role),
        ["user", "assistant"],
      );
      assertEquals(
        secondTranscript.map((turn) => turn.role),
        ["user", "assistant"],
      );
      assert(
        firstTranscript[1]?.text !== secondTranscript[1]?.text,
        "the two concurrent runs must produce independent answers",
      );
    } finally {
      hub.dispose();
      await core.stop();
      await nodeRuntime.remove(workDirA, { recursive: true });
      await nodeRuntime.remove(workDirB, { recursive: true });
    }
  });
});
