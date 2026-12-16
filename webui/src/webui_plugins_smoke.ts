// Node smoke entry for compiled-in WebUI plugins.
//
// Bundled with the real WebUI build options and run under Node: it proves the
// built-in plugin descriptors mount as Cordis fibers, register the slots the
// shell owns, expose the `opensacCore` service, render their initial views, and
// clean every contribution up on dispose.

import { createElement } from "react";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DshPluginRuntime,
  type DshModuleWindow,
  type DshPluginTransport,
  type WebuiCoreService,
} from "./dsh-plugin-runtime.ts";
import { BUILTIN_WEBUI_PLUGINS } from "./plugins/index.ts";

async function main(): Promise<number> {
  const calls: Array<{ method: string; params: unknown }> = [];
  const transport: DshPluginTransport = {
    async plugins() {
      return [];
    },
    async pluginBundle() {
      throw new Error("no package bundles expected in the built-in smoke");
    },
    async call<T>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params: params ?? {} });
      return {} as T;
    },
  };
  const target: DshModuleWindow = {};
  let selected = "";
  const runtime = new DshPluginRuntime({
    transport,
    target,
    builtins: BUILTIN_WEBUI_PLUGINS,
    hostState: { activeSessionId: "session-1", workDir: "/workspace" },
    selectSession: (id) => {
      selected = id;
    },
  });
  await runtime.load();
  const statuses = runtime.statuses();
  const statusesStable = runtime.statuses() === statuses;
  const panels = runtime.slotEntries("sidebar.panellist");
  const mains = runtime.slotEntries("main");
  const sections = runtime.slotEntries("settings.section");
  const sectionIcons = runtime.slotEntries("settings.section.icon");
  const core = sections[0]?.inject?.()["core"] as WebuiCoreService;
  await core.call("manage.env.get", {});
  core.selectSession("forked-session");
  const hostBefore = core.getState();
  runtime.setHostContext({ activeSessionId: "session-2" });
  const hostAfter = core.getState();
  const render = (
    entries: typeof mains,
    ownerProps: Record<string, unknown> = {},
  ): string[] =>
    entries.map((entry) =>
      renderToStaticMarkup(
        createElement(
          entry.component as ComponentType<Record<string, unknown>>,
          { core, close: () => {}, t: (key: string) => key, ...ownerProps },
        ),
      ),
    );
  const mainMarkup = render(mains);
  const sectionMarkup = render(sections);
  const iconMarkup = render(panels, { size: 16, active: false });
  const beforeDispose =
    panels.length + mains.length + sections.length + sectionIcons.length;
  runtime.selectPanel("stats");
  const activeBeforeDisable = runtime.activePanelId();
  await runtime.setBuiltinEnabled("builtin:webui-stats", false);
  const activeAfterDisable = runtime.activePanelId();
  const disabledStatuses = runtime.statuses();
  const panelsAfterDisable = runtime.slotEntries("sidebar.panellist");
  const mainsAfterDisable = runtime.slotEntries("main");
  await runtime.setBuiltinEnabled("builtin:webui-stats", true);
  const enabledStatuses = runtime.statuses();
  const panelsAfterEnable = runtime.slotEntries("sidebar.panellist");
  const mainsAfterEnable = runtime.slotEntries("main");
  const statusesStableAfterToggle =
    enabledStatuses === runtime.statuses() &&
    disabledStatuses !== enabledStatuses;
  await runtime.dispose();
  const afterDispose =
    runtime.slotEntries("sidebar.panellist").length +
    runtime.slotEntries("main").length +
    runtime.slotEntries("settings.section").length +
    runtime.slotEntries("settings.section.icon").length;
  process.stdout.write(
    `${JSON.stringify({
      statuses: statuses.map((status) => ({
        id: status.id,
        source: status.source,
        state: status.state,
        reason: status.reason,
      })),
      panelIds: panels.map((entry) => entry.id ?? ""),
      mainKeys: mains.map((entry) => entry.key ?? ""),
      sectionIds: sections.map((entry) => entry.id ?? ""),
      sectionIconIds: sectionIcons.map((entry) => entry.id ?? ""),
      pluginIds: mains.map((entry) => entry.pluginId),
      coreCallMethods: calls.map((call) => call.method),
      selected,
      hostBefore,
      hostAfter,
      mainMarkupLengths: mainMarkup.map((markup) => markup.length),
      sectionMarkupLengths: sectionMarkup.map((markup) => markup.length),
      iconMarkupLengths: iconMarkup.map((markup) => markup.length),
      beforeDispose,
      afterDispose,
      activeBeforeDisable,
      activeAfterDisable,
      statusesStable,
      statusesStableAfterToggle,
      disabledStats: {
        panels: panelsAfterDisable.map((entry) => entry.id ?? ""),
        mains: mainsAfterDisable.map((entry) => entry.key ?? ""),
        status: disabledStatuses.find(
          (status) => status.id === "builtin:webui-stats",
        )?.state,
        reason: disabledStatuses.find(
          (status) => status.id === "builtin:webui-stats",
        )?.reason,
      },
      enabledStats: {
        panels: panelsAfterEnable.map((entry) => entry.id ?? ""),
        mains: mainsAfterEnable.map((entry) => entry.key ?? ""),
        status: enabledStatuses.find(
          (status) => status.id === "builtin:webui-stats",
        )?.state,
      },
    })}\n`,
  );
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
