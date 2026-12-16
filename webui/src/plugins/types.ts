// Compiled-in WebUI plugin descriptors.
//
// The WebUI loads built-in features through the same Cordis slot runtime as
// out-of-repo `dsh.client` packages, but they are compiled into this bundle and
// therefore trusted by construction. Each descriptor names the panels and/or
// settings sections it contributes; `define.tsx` performs the generic slot
// registration so a feature module only owns its UI and Core RPC calls.

import type { ComponentType } from "react";
import type { WebuiCoreService } from "../dsh-plugin-runtime.ts";

/** Props every compiled-in WebUI panel/settings component receives. */
export interface WebuiPluginComponentProps {
  /** Core projection service injected by the plugin host. */
  core: WebuiCoreService;
  /** Icon presentation props (when registered as a sidebar/section icon). */
  size?: number;
  active?: boolean;
  /** Settings overlay close callback (settings sections only). */
  close?: () => void;
  /** Localizer bound to the slot entry (empty namespace returns the key). */
  t?: (key: string) => string;
}

/** A React component contributed by a built-in WebUI plugin. */
export type WebuiPluginComponent = ComponentType<WebuiPluginComponentProps>;

/** One sidebar-selectable main panel (`sidebar.panellist` + `main`). */
export interface WebuiPanelDescriptor {
  /** Stable panel id shared by the sidebar row and the `main` slot key. */
  id: string;
  label: string;
  /** Sidebar ordering; smaller comes first. */
  order?: number;
  icon: ComponentType<{ size?: number }>;
  component: WebuiPluginComponent;
}

/** One settings overlay rail section (`settings.section`). */
export interface WebuiSettingsSectionDescriptor {
  id: string;
  label: string;
  order?: number;
  icon?: ComponentType<{ size?: number }>;
  component: WebuiPluginComponent;
}

/** One compiled-in WebUI plugin. */
export interface BuiltinWebuiPlugin {
  /** Stable identity (for example `builtin:webui-cron`). */
  readonly id: string;
  /** Short display name. */
  readonly name: string;
  /** One-line description shown in the plugin inventory. */
  readonly description: string;
  readonly panels?: readonly WebuiPanelDescriptor[];
  readonly settingsSections?: readonly WebuiSettingsSectionDescriptor[];
}
