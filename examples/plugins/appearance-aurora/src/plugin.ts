// The Aurora example appearance plugin: one validated WebUI theme.
//
// It imports only public SDK types (erased at run time), contributes through
// the OpenSAC appearance seam, and references one package-relative wallpaper.
// The host validates the resource and serves it only through the Core's
// authorized appearance resource method.

import type { AppearanceContribution, PluginContext } from "opensac/sdk/plugin";

const AURORA_THEME: AppearanceContribution = {
  contractVersion: 1,
  id: "acme.aurora",
  name: "Aurora",
  description:
    "A deep violet night sky with a glowing accent and soft wallpaper.",
  version: "1.0.0",
  targets: ["webui"],
  themeType: "theme",
  modes: ["light", "dark", "system"],
  colors: {
    light: {
      background: "#f6f3ff",
      surface: "#ffffff",
      surfaceAlt: "#eee9fb",
      overlay: "#fbf9ff",
      border: "#d9d0f0",
      borderStrong: "#b9a9df",
      text: "#231b3d",
      textSecondary: "#5a4f78",
      textTertiary: "#8479a1",
      accent: "#6d4bd1",
      accentText: "#5a3bbd",
      accentFill: "#6d4bd1",
      accentFillHover: "#7d5ce0",
      sidebar: "#ede7fb",
      bubble: "#eee9fb",
      input: "#ffffff",
      error: "#c2353f",
      success: "#2f7d5b",
      warning: "#96680f",
    },
    dark: {
      background: "#0d0b1e",
      surface: "#121028",
      surfaceAlt: "#171434",
      overlay: "#241f4d",
      border: "rgba(196, 181, 253, 0.15)",
      borderStrong: "rgba(196, 181, 253, 0.28)",
      text: "#ece9fb",
      textSecondary: "#a9a3cf",
      textTertiary: "#7b75a3",
      accent: "#9f7aea",
      accentText: "#b8a2f5",
      accentFill: "#7c5cd6",
      accentFillHover: "#9f7aea",
      sidebar: "#0a0918",
      bubble: "#1d1940",
      input: "#121028",
      error: "#f87171",
      success: "#4ade80",
      warning: "#fbbf24",
    },
  },
  wallpaper: {
    path: "assets/wallpaper.png",
    mediaType: "image/png",
    bytes: 4559,
    width: 48,
    height: 32,
    alt: "Violet Aurora gradient",
  },
  compatibility: {
    format: "opensac-appearance",
    formatVersion: "1",
  },
};

/** Registers the plugin's appearance theme. */
export function register(ctx: PluginContext): void {
  ctx.appearance.contribute(AURORA_THEME);
}
