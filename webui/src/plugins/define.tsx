// Cordis adapter for compiled-in WebUI plugin descriptors.
//
// A built-in plugin is mounted as a normal Cordis fiber on the WebUI plugin
// runtime's root context. Its `apply` only registers reversible slot
// contributions through the shared `slots` service and injects the Core
// projection service, so it obeys the exact same lifetime as a package plugin.

import { createElement } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {
  DshSlotsService,
  WebuiCoreService,
} from "../dsh-plugin-runtime.ts";
import type { BuiltinWebuiPlugin } from "./types.ts";

/** The Cordis component shape a built-in WebUI plugin is mounted as. */
export interface BuiltinCordisComponent {
  name: string;
  inject: string[];
  apply(ctx: Context, config?: unknown): void;
}

/** Builds the Cordis component that registers one built-in plugin's slots. */
export function builtinWebuiCordisPlugin(
  descriptor: BuiltinWebuiPlugin,
): BuiltinCordisComponent {
  return {
    name: descriptor.id,
    inject: ["slots", "opensacCore"],
    apply(ctx: Context) {
      const slots = ctx.get("slots") as DshSlotsService | undefined;
      const core = ctx.get("opensacCore") as WebuiCoreService | undefined;
      if (slots === undefined || core === undefined) {
        throw new Error(
          `built-in WebUI plugin ${descriptor.id} requires slots and opensacCore`,
        );
      }
      const inject = (): Record<string, unknown> => ({ core });
      for (const panel of descriptor.panels ?? []) {
        const Icon = panel.icon;
        const Panel = panel.component;
        slots.inject("sidebar.panellist", () =>
          slots.register(
            {
              name: "sidebar.panellist",
              id: panel.id,
              label: panel.label,
              order: panel.order ?? 100,
              inject,
            },
            function BuiltinPanelIcon(props: Record<string, unknown>) {
              return createElement(Icon, {
                size: typeof props.size === "number" ? props.size : 16,
              });
            },
          ),
        );
        slots.inject("main", () =>
          slots.register(
            {
              name: "main",
              key: panel.id,
              order: panel.order ?? 100,
              inject,
            },
            Panel,
          ),
        );
      }
      for (const section of descriptor.settingsSections ?? []) {
        slots.inject("settings.section", () =>
          slots.register(
            {
              name: "settings.section",
              id: section.id,
              label: section.label,
              order: section.order ?? 100,
              inject,
            },
            section.component,
          ),
        );
        if (section.icon !== undefined) {
          const Icon = section.icon;
          slots.inject("settings.section.icon", () =>
            slots.register(
              {
                name: "settings.section.icon",
                id: section.id,
                order: section.order ?? 100,
                inject,
              },
              function BuiltinSettingsIcon(props: Record<string, unknown>) {
                return createElement(Icon, {
                  size: typeof props.size === "number" ? props.size : 16,
                });
              },
            ),
          );
        }
      }
    },
  };
}
