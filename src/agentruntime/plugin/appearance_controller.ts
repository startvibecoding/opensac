// Core appearance projection/controller.
//
// The appearance registry belongs to the plugin host; this module turns its
// validated registrations into the small, secret-safe projection the Core
// exposes over JSON-RPC and serves only declared resources by opaque theme id.
// The user's selected theme is a display preference stored sparsely in
// settings.json (`appearance`), never in a second frontend store.

import {
  saveGlobalSettingsPatch,
  type Settings,
} from "../../config/settings.ts";
import { encodeBase64 } from "../../compat/encoding.ts";
import type {
  AppearanceCompatibility,
  AppearanceContribution,
} from "../../../sdk/plugin/appearance.ts";
import type { PluginHostProvider } from "./bootstrap.ts";

/** One registered theme as the Core projects it (never a filesystem path). */
export interface CoreAppearanceThemeView {
  id: string;
  name: string;
  description: string;
  version: string;
  pluginId: string;
  source: string;
  targets: string[];
  themeType: string;
  modes: string[];
  variables: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  colors?: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  wallpaper: {
    mediaType: string;
    bytes: number;
    sha256?: string;
    width?: number;
    height?: number;
    alt?: string;
  } | null;
  compatibility?: {
    format?: string;
    formatVersion?: string;
    source?: string;
    sourceVersion?: string;
    unsupported?: string[];
  };
  selected: boolean;
}

/** One detected DSH appearance plugin that could not be imported. */
export interface CoreAppearanceIncompatibleView {
  pluginId: string;
  reason: string;
}

/** The Core appearance list/selection projection. */
export interface CoreAppearanceSnapshot {
  available: boolean;
  selectedId: string;
  themes: CoreAppearanceThemeView[];
  incompatible: CoreAppearanceIncompatibleView[];
}

/** One declared appearance resource read back through the Core. */
export interface CoreAppearanceResourceView {
  themeId: string;
  resource: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  contentBase64: string;
}

/** The Core extension surface for appearance management. */
export interface CoreAppearanceController {
  list(): Promise<CoreAppearanceSnapshot>;
  get(): Promise<CoreAppearanceSnapshot>;
  set(input: {
    id?: string | null;
    enabled?: boolean;
  }): Promise<CoreAppearanceSnapshot>;
  resource(input: {
    themeId: string;
    resource?: string;
  }): Promise<CoreAppearanceResourceView>;
}

/** Creates the production appearance controller over one shared plugin host. */
export function createAppearanceController(input: {
  settings: Settings;
  pluginHost: PluginHostProvider;
}): CoreAppearanceController {
  const { settings, pluginHost } = input;

  const snapshot = async (): Promise<CoreAppearanceSnapshot> => {
    const host = await pluginHost.get();
    const registrations = await host.appearanceRegistrations();
    const selectedRaw = (settings.appearance ?? "").trim();
    const registeredIds = new Set(
      registrations.map((entry) => entry.contribution.id),
    );
    const selectedId =
      selectedRaw !== "" && registeredIds.has(selectedRaw) ? selectedRaw : "";
    const themes = registrations
      .filter((entry) => entry.contribution.targets.includes("webui"))
      .map((entry) => themeView(entry, selectedId));
    const incompatible = host.appearanceIncompatibilities().map((entry) => ({
      pluginId: entry.pluginId,
      reason: entry.reason,
    }));
    return {
      available: true,
      selectedId,
      themes,
      incompatible,
    };
  };

  return {
    list: snapshot,
    get: snapshot,
    async set(update) {
      const enabled = update.enabled !== false;
      let nextId = "";
      if (enabled && update.id === undefined) {
        throw new Error("appearance id must be a string or null");
      }
      if (enabled && update.id !== null && update.id !== undefined) {
        if (typeof update.id !== "string") {
          throw new Error("appearance id must be a string or null");
        }
        nextId = update.id.trim();
        if (nextId !== "") {
          const host = await pluginHost.get();
          const registrations = await host.appearanceRegistrations();
          if (
            !registrations.some(
              (entry) =>
                entry.contribution.id === nextId &&
                entry.contribution.targets.includes("webui"),
            )
          ) {
            throw new Error(
              `appearance theme is not installed or compatible: ${nextId}`,
            );
          }
        }
      }
      saveGlobalSettingsPatch({
        appearance: nextId === "" ? null : nextId,
      });
      if (nextId === "") delete settings.appearance;
      else settings.appearance = nextId;
      return await snapshot();
    },
    async resource(request) {
      const themeId = request.themeId.trim();
      if (themeId === "") throw new Error("themeId is required");
      const slot = (request.resource ?? "wallpaper").trim();
      if (slot !== "wallpaper") {
        throw new Error(`appearance resource is not supported: ${slot}`);
      }
      const host = await pluginHost.get();
      const resource = await host.appearanceResource(themeId, slot);
      return {
        themeId,
        resource: slot,
        mediaType: resource.mediaType,
        bytes: resource.bytes,
        sha256: resource.sha256,
        contentBase64: encodeBase64(resource.data),
      };
    },
  };
}

function themeView(
  entry: {
    contribution: AppearanceContribution;
    pluginId: string;
    source: string;
    variables: {
      readonly light?: Readonly<Record<string, string>>;
      readonly dark?: Readonly<Record<string, string>>;
    };
  },
  selectedId: string,
): CoreAppearanceThemeView {
  const contribution = entry.contribution;
  const wallpaper = contribution.wallpaper;
  return {
    id: contribution.id,
    name: contribution.name,
    description: contribution.description ?? "",
    version: contribution.version,
    pluginId: entry.pluginId,
    source: entry.source,
    targets: [...contribution.targets],
    themeType: contribution.themeType,
    modes: [...contribution.modes],
    variables: {
      ...(entry.variables.light === undefined
        ? {}
        : { light: { ...entry.variables.light } }),
      ...(entry.variables.dark === undefined
        ? {}
        : { dark: { ...entry.variables.dark } }),
    },
    ...(contribution.colors === undefined
      ? {}
      : { colors: cloneColors(contribution.colors) }),
    wallpaper:
      wallpaper === undefined
        ? null
        : {
            mediaType: wallpaper.mediaType,
            bytes: wallpaper.bytes,
            ...(wallpaper.sha256 === undefined
              ? {}
              : { sha256: wallpaper.sha256 }),
            ...(wallpaper.width === undefined
              ? {}
              : { width: wallpaper.width }),
            ...(wallpaper.height === undefined
              ? {}
              : { height: wallpaper.height }),
            ...(wallpaper.alt === undefined ? {} : { alt: wallpaper.alt }),
          },
    ...(contribution.compatibility === undefined
      ? {}
      : { compatibility: cloneCompatibility(contribution.compatibility) }),
    selected: contribution.id === selectedId,
  };
}

function cloneColors(colors: {
  readonly light?: Readonly<Record<string, string>>;
  readonly dark?: Readonly<Record<string, string>>;
}): { light?: Record<string, string>; dark?: Record<string, string> } {
  return {
    ...(colors.light === undefined ? {} : { light: { ...colors.light } }),
    ...(colors.dark === undefined ? {} : { dark: { ...colors.dark } }),
  };
}

function cloneCompatibility(
  compatibility: AppearanceCompatibility,
): NonNullable<CoreAppearanceThemeView["compatibility"]> {
  return {
    ...(compatibility.format === undefined
      ? {}
      : { format: compatibility.format }),
    ...(compatibility.formatVersion === undefined
      ? {}
      : { formatVersion: compatibility.formatVersion }),
    ...(compatibility.source === undefined
      ? {}
      : { source: compatibility.source }),
    ...(compatibility.sourceVersion === undefined
      ? {}
      : { sourceVersion: compatibility.sourceVersion }),
    ...(compatibility.unsupported === undefined
      ? {}
      : { unsupported: [...compatibility.unsupported] }),
  };
}
