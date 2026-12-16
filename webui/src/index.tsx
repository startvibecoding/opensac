// The WebUI entry: the OpenSAC Core projection of dsh's shell.
//
// The frame, sidebar column, conversation screen, settings overlay, and
// attachments overlay are all built from the vendored deepseek-harness screen
// sheets (`webui/vendored/screens/**`), so the WebUI is a projection of the same
// presentation layer the dsh clients render, wired onto the OpenSAC Core
// protocol instead of dsh's Host.
//
// The shell owns the two stores and the route: the session list decides which
// conversation is selected, and the conversation store owns that conversation's
// state. Overlays do not touch the stores' contents.
//
// The Core endpoint comes from the page itself (`<meta name="opensac-core">`),
// which the `opensac web` entry sets; it defaults to the page's own origin.

import {
  StrictMode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";

import "./styles.ts";
import { CoreClient } from "./core-client.ts";
import { transportFromClient } from "./store.ts";
import { ConversationHub } from "./conversation-hub.ts";
import { SessionListStore } from "./session-store.ts";
import { SettingsStore } from "./settings-store.ts";
import { AttachmentStore } from "./attachment-store.ts";
import { AppFrame } from "./shell/app_frame.tsx";
import { Sidebar } from "./shell/sidebar.tsx";
import { ConversationScreen } from "./shell/conversation.tsx";
import { SettingsScreen } from "./shell/settings.tsx";
import { AttachmentPanel } from "./attachment-panel.tsx";
import { DshPluginRuntime } from "./dsh-plugin-runtime.ts";
import { BUILTIN_WEBUI_PLUGINS } from "./plugins/index.ts";
import { DshSlot } from "./shell/dsh_slots.tsx";
import { installTheme, applyAppearance } from "./shell/theme.ts";
import { Storyboard } from "../storyboard/index.tsx";

/** The routes this shell serves. */
type Route = "conversation" | "settings" | "attachments" | "storyboard";

/** Reads the Core base URL from the document, defaulting to this origin. */
function coreBaseUrl(): string {
  const meta = document.querySelector('meta[name="opensac-core"]');
  const value = meta?.getAttribute("content")?.trim() ?? "";
  if (value !== "") return value.replace(/\/+$/, "");
  return window.location.origin;
}

/** Reads the work directory from the document, defaulting to the page path. */
function workDir(): string {
  const meta = document.querySelector('meta[name="opensac-workdir"]');
  const value = meta?.getAttribute("content")?.trim() ?? "";
  return value === "" ? "/" : value;
}

/** Reads the Core password, when the page carries one (local dev only). */
function corePassword(): string {
  const meta = document.querySelector('meta[name="opensac-core-password"]');
  return meta?.getAttribute("content")?.trim() ?? "";
}

/** Maps the location hash onto one of the shell's routes. */
function routeOf(hash: string): Route {
  if (hash.startsWith("#/settings")) return "settings";
  if (hash.startsWith("#/attachments")) return "attachments";
  if (hash.startsWith("#/storyboard")) return "storyboard";
  return "conversation";
}

/** Maps the settings hash onto an initial settings rail section. */
function settingsSectionOf(hash: string): string {
  const prefix = "#/settings/";
  if (hash.startsWith(prefix)) {
    const section = hash.slice(prefix.length).split(/[?&]/)[0]?.trim() ?? "";
    if (section !== "") return section;
  }
  return "general";
}

/** One page-load shell: the client and the stores belong to this tab. */
function useShell(): {
  client: CoreClient;
  sessions: SessionListStore;
  hub: ConversationHub;
  settings: SettingsStore;
  attachments: AttachmentStore;
  webuiPlugins: DshPluginRuntime;
  workDir: string;
} {
  const [shell] = useState(() => {
    const client = new CoreClient({
      baseUrl: coreBaseUrl(),
      password: corePassword(),
    });
    const directory = workDir();
    const sessions = new SessionListStore({
      transport: client,
      workDir: directory,
    });
    const hub = new ConversationHub({
      transport: transportFromClient(client),
      workDir: directory,
    });
    const webuiPlugins: DshPluginRuntime = new DshPluginRuntime({
      transport: {
        plugins: () => client.plugins(),
        pluginBundle: (id) => client.pluginBundle(id),
        call: (method, params) => client.call(method, params),
      },
      builtins: BUILTIN_WEBUI_PLUGINS,
      hostState: { workDir: directory },
      selectSession: (sessionId) => {
        webuiPlugins.selectPanel(null);
        sessions.select(sessionId);
        void hub.openSession(sessionId);
        void sessions.refresh();
      },
    });
    return {
      client,
      sessions,
      hub,
      settings: new SettingsStore({ transport: client, workDir: directory }),
      attachments: new AttachmentStore({ transport: client }),
      webuiPlugins,
      workDir: directory,
    };
  });
  return shell;
}

function App(): React.ReactNode {
  const [route, setRoute] = useState<Route>(() =>
    routeOf(window.location.hash),
  );
  const [settingsSection, setSettingsSection] = useState<string>(() =>
    settingsSectionOf(window.location.hash),
  );
  useEffect(() => {
    const onHashChange = (): void => {
      const hash = window.location.hash;
      setRoute(routeOf(hash));
      setSettingsSection(settingsSectionOf(hash));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  useEffect(() => installTheme(), []);

  const shell = useShell();
  const [appearance, setAppearance] = useState(
    () => shell.settings.getState().appearance,
  );
  useEffect(() => {
    const unsubscribe = shell.settings.subscribe(() =>
      setAppearance(shell.settings.getState().appearance),
    );
    void shell.settings.loadAppearance();
    return () => {
      unsubscribe();
      void applyAppearance(null);
    };
  }, [shell]);
  useEffect(() => {
    const selected =
      appearance.themes.find((theme) => theme.id === appearance.selectedId) ??
      null;
    void applyAppearance(selected, (themeId) =>
      shell.settings.loadWallpaper(themeId),
    );
  }, [appearance, shell]);
  const [workDir, setWorkDir] = useState(shell.workDir);
  const activePanelId = useSyncExternalStore(
    (listener) => shell.webuiPlugins.subscribe(listener),
    () => shell.webuiPlugins.activePanelId(),
    () => shell.webuiPlugins.activePanelId(),
  );
  const hubState = useSyncExternalStore(
    (listener) => shell.hub.subscribe(listener),
    () => shell.hub.getState(),
    () => shell.hub.getState(),
  );
  const workDirRef = useRef(workDir);
  workDirRef.current = workDir;

  useEffect(() => {
    void shell.sessions.refresh();
  }, [shell]);

  useEffect(() => {
    void shell.webuiPlugins.load();
  }, [shell]);

  useEffect(() => {
    shell.webuiPlugins.setHostContext({
      activeSessionId: hubState.activeSessionId,
    });
  }, [shell, hubState.activeSessionId]);

  useEffect(() => {
    shell.webuiPlugins.setHostContext({ workDir });
  }, [shell, workDir]);

  // The hub keeps one live store per open session, so several projects can run
  // at once in this tab. Mirror its active session into the sidebar selection
  // and the attachment panel; selection changes coming from other surfaces
  // (plugins, forked sessions) are routed back through the hub.
  useEffect(() => {
    const active = hubState.activeSessionId;
    if (active === "") {
      void shell.attachments.open("");
      return;
    }
    if (shell.sessions.getState().activeSessionId !== active) {
      shell.sessions.select(active);
    }
    if (
      !shell.sessions.getState().rows.some((row) => row.sessionId === active)
    ) {
      void shell.sessions.refresh();
    }
    void shell.attachments.open(active);
  }, [shell, hubState.activeKey, hubState.activeSessionId]);

  useEffect(() => {
    const unsubscribe = shell.sessions.subscribe(() => {
      const selected = shell.sessions.getState().activeSessionId;
      if (selected === "") return;
      if (shell.hub.getState().activeSessionId === selected) return;
      const row = shell.sessions
        .getState()
        .rows.find((entry) => entry.sessionId === selected);
      void shell.hub.openSession(selected, row?.workDir ?? workDirRef.current);
    });
    return unsubscribe;
  }, [shell]);

  // The shell is the single owner of the initial conversation. The guard makes
  // the effect idempotent: React's StrictMode replays effects on mount, and a
  // second newConversation() would mint an orphaned Core session.
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    if (shell.hub.activeStore() === undefined) {
      void shell.hub.newConversation(workDir).then(() => {
        void shell.sessions.refresh();
      });
    }
  }, [shell, workDir]);

  // Refresh the persisted list and running indicators on run phase transitions
  // across every open tab (including hidden background runs).
  const lastRunKey = useRef("");
  useEffect(() => {
    const key = [
      hubState.runningSessionIds.join(","),
      ...hubState.tabs.map(
        (tab) =>
          `${tab.key}:${tab.sessionId}:${tab.phase}:${tab.decisions}:${tab.error}`,
      ),
    ].join("|");
    if (key === lastRunKey.current) return;
    lastRunKey.current = key;
    if (
      hubState.runningSessionIds.length > 0 ||
      hubState.tabs.some((tab) => tab.sessionId !== "" && tab.phase !== "idle")
    ) {
      void shell.sessions.refresh();
    }
  }, [shell, hubState]);

  const startNewConversation = (dir?: string): void => {
    shell.webuiPlugins.selectPanel(null);
    const next = (dir ?? workDir).trim() || workDir;
    if (next !== workDir) {
      shell.settings.setWorkDir(next);
      shell.sessions.setDefaultWorkDir(next);
      shell.hub.setWorkDir(next);
      setWorkDir(next);
    }
    void shell.hub.newConversation(next).then(() => {
      void shell.sessions.refresh();
    });
  };

  const changeWorkspace = async (path: string): Promise<void> => {
    const next = path.trim();
    if (next === "" || next === workDir) return;
    shell.settings.setWorkDir(next);
    shell.sessions.setDefaultWorkDir(next);
    shell.hub.setWorkDir(next);
    setWorkDir(next);
    shell.webuiPlugins.selectPanel(null);
    await shell.hub.newConversation(next);
    void shell.sessions.refresh();
  };

  const selectSession = (sessionId: string, rowWorkDir?: string): void => {
    shell.webuiPlugins.selectPanel(null);
    shell.sessions.select(sessionId);
    const row = shell.sessions
      .getState()
      .rows.find((entry) => entry.sessionId === sessionId);
    void shell.hub.openSession(
      sessionId,
      row?.workDir ?? rowWorkDir ?? workDir,
    );
  };

  const activeStore = shell.hub.activeStore();
  const sessionTabs =
    hubState.tabs.length > 1
      ? hubState.tabs.map((tab) => {
          const row = shell.sessions
            .getState()
            .rows.find((entry) => entry.sessionId === tab.sessionId);
          const label =
            tab.title === "New session" &&
            row !== undefined &&
            (row.title !== undefined || row.preview !== "")
              ? (row.title ?? row.preview)
              : tab.title;
          return {
            key: tab.key,
            sessionId: tab.sessionId,
            label,
            workDir: tab.workDir,
            running: tab.running,
            decisions: tab.decisions,
            active: tab.active,
          };
        })
      : [];
  const closeSessionTab = (key: string): void => {
    shell.hub.closeTab(key);
    if (shell.hub.getState().tabs.length === 0) {
      void shell.hub.newConversation(workDir).then(() => {
        void shell.sessions.refresh();
      });
    }
  };

  const openSettings = (): void => {
    window.location.hash = "#/settings";
  };
  const openPlugins = (): void => {
    window.location.hash = "#/settings/plugins";
  };
  const closeOverlay = (): void => {
    window.location.hash = "#/";
  };

  if (route === "storyboard") return <Storyboard />;

  return (
    <AppFrame
      renderSidebar={(toggle) => (
        <Sidebar
          store={shell.sessions}
          toggle={toggle}
          webuiPlugins={shell.webuiPlugins}
          activePanelId={activePanelId}
          onSelectPanel={(panelId) =>
            shell.webuiPlugins.selectPanel(panelId || null)
          }
          onSelect={selectSession}
          onNew={() => startNewConversation()}
          onNewInWorkDir={(dir) => startNewConversation(dir)}
          runningSessionIds={hubState.runningSessionIds}
          openSessionIds={hubState.tabs.map((tab) => tab.sessionId)}
          onDeleted={(sessionId) => shell.hub.removeSession(sessionId)}
          onSettings={openSettings}
          onPlugins={openPlugins}
        />
      )}
      overlay={
        <>
          <DshSlot runtime={shell.webuiPlugins} name="shell.overlay" />
          {route === "settings" ? (
            <SettingsScreen
              store={shell.settings}
              webuiPlugins={shell.webuiPlugins}
              initialSection={settingsSection}
              onClose={closeOverlay}
            />
          ) : route === "attachments" ? (
            <AttachmentPanel store={shell.attachments} onClose={closeOverlay} />
          ) : null}
        </>
      }
    >
      {activePanelId !== "" ? (
        <div className="plugin-main-panel" data-opensac-plugin-panel="">
          <DshSlot
            runtime={shell.webuiPlugins}
            name="main"
            slotKey={activePanelId}
            ownerProps={{ activePanelId }}
          />
        </div>
      ) : activeStore !== undefined ? (
        <ConversationScreen
          key={hubState.activeKey}
          store={activeStore}
          workDir={activeStore.getState().workDir}
          webuiPlugins={shell.webuiPlugins}
          sessionTabs={sessionTabs}
          onSelectTab={(key) => {
            shell.hub.select(key);
            const sessionId = shell.hub.activeSessionId();
            if (sessionId !== "") shell.sessions.select(sessionId);
          }}
          onCloseTab={closeSessionTab}
          pickWorkspace={() => shell.client.pickWorkspace()}
          browseWorkspace={(path) => shell.client.browseWorkspace(path)}
          onChangeWorkDir={changeWorkspace}
        />
      ) : (
        <div className="plugin-main-panel" data-opensac-conversation-loading="">
          Loading conversation…
        </div>
      )}
    </AppFrame>
  );
}

const container = document.getElementById("root");
if (container !== null) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
