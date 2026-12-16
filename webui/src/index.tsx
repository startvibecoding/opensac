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
import { ConversationStore, transportFromClient } from "./store.ts";
import { SessionListStore } from "./session-store.ts";
import { SettingsStore } from "./settings-store.ts";
import { AttachmentStore } from "./attachment-store.ts";
import { AppFrame } from "./shell/app_frame.tsx";
import { Sidebar } from "./shell/sidebar.tsx";
import { ConversationScreen } from "./shell/conversation.tsx";
import { SettingsScreen } from "./shell/settings.tsx";
import { AttachmentPanel } from "./attachment-panel.tsx";
import { DshPluginRuntime } from "./dsh-plugin-runtime.ts";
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
  return hash.startsWith("#/settings/plugins") ? "plugins" : "general";
}

/** One page-load shell: the client and the three stores belong to this tab. */
function useShell(): {
  client: CoreClient;
  sessions: SessionListStore;
  conversation: ConversationStore;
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
    return {
      client,
      sessions: new SessionListStore({ transport: client, workDir: directory }),
      conversation: new ConversationStore({
        transport: transportFromClient(client),
        workDir: directory,
      }),
      settings: new SettingsStore({ transport: client, workDir: directory }),
      attachments: new AttachmentStore({ transport: client }),
      webuiPlugins: new DshPluginRuntime({
        transport: {
          plugins: () => client.plugins(),
          pluginBundle: (id) => client.pluginBundle(id),
        },
      }),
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
  const [selected, setSelected] = useState("");
  const [workDir, setWorkDir] = useState(shell.workDir);
  const activePanelId = useSyncExternalStore(
    (listener) => shell.webuiPlugins.subscribe(listener),
    () => shell.webuiPlugins.activePanelId(),
    () => shell.webuiPlugins.activePanelId(),
  );

  useEffect(() => {
    void shell.sessions.refresh();
  }, [shell]);

  useEffect(() => {
    void shell.webuiPlugins.load();
  }, [shell]);

  // The sidebar selection drives the conversation: an empty selection is a
  // brand-new conversation, a selected one is resumed through the Core.
  useEffect(() => {
    const unsubscribe = shell.sessions.subscribe(() => {
      setSelected(shell.sessions.getState().activeSessionId);
    });
    return unsubscribe;
  }, [shell]);

  // The shell is the single owner of session creation/resume. The guard makes
  // the effect idempotent: React's StrictMode replays effects on mount, and a
  // second `startNew()` would mint an orphaned Core session every page load.
  const handledSelection = useRef<string | null>(null);
  useEffect(() => {
    if (handledSelection.current === selected) return;
    handledSelection.current = selected;
    if (selected === "") {
      void shell.conversation.startNew();
      void shell.attachments.open("");
      return;
    }
    void shell.attachments.open(selected);
    if (selected === shell.conversation.getState().sessionId) return;
    void shell.conversation.resume(selected);
  }, [selected, shell]);

  // A new Core session is minted by the first accepted prompt; re-read the
  // Core's own list and select the new identity without a second open.
  //
  // Only a session/phase *transition* refreshes: a running turn commits once per
  // streamed event, and refreshing on every commit would issue one
  // `session.listPersisted` RPC per delta.
  useEffect(() => {
    let lastKey = "";
    const unsubscribe = shell.conversation.subscribe(() => {
      const state = shell.conversation.getState();
      if (state.sessionId === "" || state.phase === "idle") return;
      const key = `${state.sessionId}:${state.phase}`;
      if (key === lastKey) return;
      lastKey = key;
      void shell.sessions.refresh().then(() => {
        if (shell.sessions.getState().activeSessionId === "") {
          shell.sessions.select(state.sessionId);
        }
      });
    });
    return unsubscribe;
  }, [shell]);

  const changeWorkspace = async (path: string): Promise<void> => {
    const next = path.trim();
    if (next === "" || next === workDir) return;
    // The workspace switch starts a fresh conversation in the selected
    // directory; mark the selection effect as handled so it does not mint a
    // second session when the sidebar's active row clears.
    handledSelection.current = "";
    shell.settings.setWorkDir(next);
    setWorkDir(next);
    await shell.conversation.startNew(next);
    shell.attachments.open("");
    await shell.sessions.setWorkDir(next);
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
          onSelect={(sessionId) => {
            shell.webuiPlugins.selectPanel(null);
            shell.sessions.select(sessionId);
          }}
          onNew={() => {
            shell.webuiPlugins.selectPanel(null);
            shell.sessions.selectNew();
          }}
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
      ) : (
        <ConversationScreen
          store={shell.conversation}
          workDir={workDir}
          webuiPlugins={shell.webuiPlugins}
          pickWorkspace={() => shell.client.pickWorkspace()}
          browseWorkspace={(path) => shell.client.browseWorkspace(path)}
          onChangeWorkDir={changeWorkspace}
        />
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
