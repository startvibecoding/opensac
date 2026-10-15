// The WebUI entry: the shell, with the conversation screen as the default route,
// the settings screen on `#/settings`, and the primitives storyboard on
// `#/storyboard`.
//
// The shell owns the two stores and the route, and nothing else: the session list
// decides which conversation is selected, and the conversation store owns that
// conversation's state. A route change never touches either store's contents —
// switching to Settings and back leaves the conversation exactly as it was.
//
// The Core endpoint comes from the page itself (`<meta name="opensac-core">`),
// which the `opensac web` entry can set later; until then the page defaults to
// its own origin — the same host that served it — so no configuration is needed
// for the local case.

import { StrictMode, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import "./styles.ts";
import { CoreClient } from "./core-client.ts";
import { ConversationStore, transportFromClient } from "./store.ts";
import { ConversationScreen } from "./conversation-screen.tsx";
import { SessionListStore } from "./session-store.ts";
import { SessionSidebar } from "./session-sidebar.tsx";
import { SettingsStore } from "./settings-store.ts";
import { SettingsScreen } from "./settings-screen.tsx";
import { AttachmentStore } from "./attachment-store.ts";
import { AttachmentPanel } from "./attachment-panel.tsx";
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

function App(): React.ReactNode {
  const [route, setRoute] = useState<Route>(() =>
    routeOf(window.location.hash),
  );
  useEffect(() => {
    const onHashChange = (): void => setRoute(routeOf(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // One client and one set of stores per page load: the session list, the
  // conversation, and the settings document all belong to this tab.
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
    const conversation = new ConversationStore({
      transport: transportFromClient(client),
      workDir: directory,
    });
    const settings = new SettingsStore({
      transport: client,
      workDir: directory,
    });
    const attachments = new AttachmentStore({ transport: client });
    return {
      client,
      sessions,
      conversation,
      settings,
      attachments,
      workDir: directory,
    };
  });

  // The sidebar reads the persisted sessions once per page load; the Core owns
  // the rows, so there is nothing to poll.
  useEffect(() => {
    void shell.sessions.refresh();
  }, [shell]);

  if (route === "storyboard") return <Storyboard />;
  if (route === "settings") {
    return (
      <SettingsScreen
        store={shell.settings}
        onBack={() => {
          window.location.hash = "#/";
        }}
      />
    );
  }
  if (route === "attachments") {
    return (
      <AttachmentPanel
        store={shell.attachments}
        onBack={() => {
          window.location.hash = "#/";
        }}
      />
    );
  }

  return (
    <Shell
      sessions={shell.sessions}
      conversation={shell.conversation}
      attachments={shell.attachments}
      workDir={shell.workDir}
    />
  );
}

/** Props for the shell body: the sidebar beside the conversation screen. */
interface ShellProps {
  sessions: SessionListStore;
  conversation: ConversationStore;
  attachments: AttachmentStore;
  workDir: string;
}

/** Renders the sidebar and the conversation of the selected session. */
function Shell({
  sessions,
  conversation,
  attachments,
  workDir,
}: ShellProps): React.ReactNode {
  const state = useSyncExternalStore(
    (listener) => sessions.subscribe(listener),
    () => sessions.getState(),
  );
  const selected = state.activeSessionId;
  useEffect(() => {
    // An empty selection is a brand-new conversation: the store clears the
    // current one and lets the Core mint the identity. A selected one is resumed
    // through the Core.
    if (selected === "") {
      void conversation.startNew();
      return;
    }
    void conversation.resume(selected);
    // The attachment panel follows the same selection: it lists one session's
    // files, so it is pointed at whichever conversation is open.
    void attachments.open(selected);
  }, [selected, conversation, attachments]);
  return (
    <div className="shell">
      <SessionSidebar
        store={sessions}
        onSelect={(sessionId) => sessions.select(sessionId)}
        onNew={() => sessions.selectNew()}
      />
      <ConversationScreen store={conversation} workDir={workDir} />
      <nav className="shell-nav">
        <a href="#/attachments">Attachments</a>
        <a href="#/settings">Settings</a>
      </nav>
    </div>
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
