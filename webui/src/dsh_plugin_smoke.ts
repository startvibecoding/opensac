// Node smoke entry for the browser-side dsh WebUI plugin runtime.
//
// `dsh_plugin_runtime_test.ts` bundles this entry with the real WebUI build
// options and runs it, proving the lazy-CJS loader, Cordis activation, slot
// registration, and diagnostics without a browser.

import {
  DshPluginRuntime,
  LazyCjsModuleTable,
  type DshModuleWindow,
  type DshPluginTransport,
} from "./dsh-plugin-runtime.ts";

const GOOD_BUNDLE = [
  "window.__ModuleLoader__.load({",
  '  id: "@acme/dsh-card",',
  "  factory: (require) => {",
  "    const React = require('react');",
  "    function Card(props) {",
  "      return React.createElement('div', null, props.t('label') + ':' + props.answer);",
  "    }",
  "    return {",
  "      inject: ['slots', 'locale', 'theme'],",
  "      apply(ctx) {",
  "        ctx.locale.register('acme', {",
  "          en: { label: 'Hello' },",
  "          zh: { label: '你好' },",
  "        });",
  "        ctx.slots.subscribe('conversation.chat.commandview', () => {",
  "          globalThis.__acmeSlotEvent = true;",
  "        });",
  "        ctx.slots.inject('settings.plugin.item', () =>",
  "          ctx.slots.register({",
  "            name: 'settings.plugin.item',",
  "            key: 'acme-settings',",
  "            locale: 'acme',",
  "            inject: () => ({ answer: 42 }),",
  "          }, Card),",
  "        );",
  "        ctx.slots.inject('conversation.chat.commandview', () =>",
  "          ctx.slots.register({",
  "            name: 'conversation.chat.commandview',",
  "            key: 'acme-command',",
  "            locale: 'acme',",
  "          }, () => null),",
  "        );",
  "        ctx.inject(['settingsScope'], (scoped) => {",
  "          scoped.slots.inject('settings.plugin.item', () =>",
  "            scoped.slots.register({",
  "              name: 'settings.plugin.item',",
  "              key: 'acme-scoped',",
  "              locale: 'acme',",
  "            }, () => null),",
  "          );",
  "        });",
  "        globalThis.__acmeLocale = ctx.locale.getSnapshot();",
  "        globalThis.__acmeTheme = ctx.theme.getTheme();",
  "      },",
  "    };",
  "  },",
  "});",
  "",
].join("\n");

const MISSING_MODULE_BUNDLE = [
  "window.__ModuleLoader__.load({",
  '  id: "@acme/dsh-missing",',
  "  factory: (require) => {",
  "    require('@deepseek-ai/dsh-client-unavailable');",
  "    return { apply() {} };",
  "  },",
  "});",
  "",
].join("\n");

async function main(): Promise<number> {
  const target: DshModuleWindow = {};
  const transport: DshPluginTransport = {
    async plugins() {
      return [
        {
          id: "acme.dsh-card",
          source: "global",
          path: "/plugins/acme.dsh-card",
          apiVersion: 1,
          contributes: ["cordis"],
          hooks: [],
          trusted: true,
          enabled: true,
          loaded: true,
          reason: "",
          webuiClient: {
            declared: true,
            platform: "web",
            available: true,
            inject: ["@deepseek-ai/dsh-client-ui-settings"],
            external: [],
            reason: "",
          },
        },
        {
          id: "acme.dsh-missing",
          source: "global",
          path: "/plugins/acme.dsh-missing",
          apiVersion: 1,
          contributes: ["cordis"],
          hooks: [],
          trusted: true,
          enabled: true,
          loaded: true,
          reason: "",
          webuiClient: {
            declared: true,
            platform: "web",
            available: true,
            inject: [],
            external: [],
            reason: "",
          },
        },
      ];
    },
    async pluginBundle(id: string) {
      return {
        id,
        packageName:
          id === "acme.dsh-card" ? "@acme/dsh-card" : "@acme/dsh-missing",
        code: id === "acme.dsh-card" ? GOOD_BUNDLE : MISSING_MODULE_BUNDLE,
        bytes: 0,
      };
    },
  };
  const runtime = new DshPluginRuntime({ transport, target });
  await runtime.load();
  const statuses = runtime.statuses();
  const card = runtime.slotEntries("settings.plugin.item");
  const entry = card.find((item) => item.key === "acme-settings");
  const injected = entry?.inject?.() ?? {};
  const props = entry === undefined ? {} : { answer: injected["answer"] };
  const commandEntries = runtime.slots.entriesOfSlot(
    "conversation.chat.commandview",
  );
  const scopedEntry = card.find((item) => item.key === "acme-scoped");
  // The native module loader still exposes the React/JSX baseline modules.
  const modules = new LazyCjsModuleTable();
  const hasReact = modules.has("react") && modules.has("react/jsx-runtime");
  const t =
    entry?.locale === undefined
      ? ""
      : runtime.locale.translate(entry.locale, "label");
  await runtime.dispose();
  const afterDispose = runtime.slotEntries("settings.plugin.item").length;

  process.stdout.write(
    `${JSON.stringify({
      statuses: statuses.map((status) => ({
        id: status.id,
        state: status.state,
        reason: status.reason,
        missing: status.missingServices,
      })),
      slots: card.length,
      slotKey: entry?.key ?? "",
      t,
      answer: props.answer ?? null,
      hasReact,
      afterDispose,
      optionId: entry?.options["key"] ?? "",
      pluginIds: card.map((item) => item.pluginId),
      scopedPluginId: scopedEntry?.pluginId ?? "",
      commandOptions: commandEntries.map((item) => item.options["key"] ?? ""),
      slotEvent:
        (globalThis as Record<string, unknown>)["__acmeSlotEvent"] === true,
      localeActive:
        (globalThis as Record<string, unknown>)["__acmeLocale"] !== undefined,
      themeThemes:
        (globalThis as Record<string, unknown>)["__acmeTheme"] !== undefined,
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
