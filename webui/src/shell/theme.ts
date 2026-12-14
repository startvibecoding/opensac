// The WebUI's appearance preferences and plugin-contributed themes.
//
// The light / dark / system preference is browser display state persisted in
// `localStorage`, exactly as before. A plugin appearance theme is a separate
// canonical selection projected by the Core (`manage.appearance.list`): its
// validated CSS variables are applied through a dedicated style element and its
// optional wallpaper is fetched through the Core resource method into a
// controlled background layer. Switching or clearing always removes the old
// style and wallpaper first, so a reload or a removed plugin cannot leave a
// stale theme behind.

import type { CoreAppearanceTheme } from "../core-client.ts";

/** The three appearance preferences. */
export type ThemePreference = "light" | "dark" | "system";

/** The `localStorage` key the preference lives under. */
const STORAGE_KEY = "opensac.theme";

/** The style element id for applied appearance variables. */
export const APPEARANCE_STYLE_ID = "opensac-appearance-style";

/** The body attribute marking an active plugin appearance. */
export const APPEARANCE_ATTRIBUTE = "data-opensac-appearance";

/** The body attribute marking an active wallpaper layer. */
export const WALLPAPER_ACTIVE_ATTRIBUTE = "data-opensac-wallpaper-active";

/** The wallpaper layer attribute. */
export const WALLPAPER_LAYER_ATTRIBUTE = "data-opensac-wallpaper-layer";

const WALLPAPER_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const SAFE_VARIABLE_NAME = /^--[a-zA-Z0-9-]+$/;
const SAFE_CSS_VALUE =
  /^(?!.*(?:url\s*\(|expression\s*\(|@import|[;{}<>]|[\u0000-\u001f\u007f])).+$/i;
const SAFE_BASE64 = /^[A-Za-z0-9+/=]+$/;
const MAX_WALLPAPER_BASE64_CHARS = 6 * 1024 * 1024;

let appearanceStyle: HTMLStyleElement | undefined;
let wallpaperLayer: HTMLElement | undefined;
let appearanceGeneration = 0;

/** Reads the stored preference, defaulting to `system`. */
export function readTheme(): ThemePreference {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (value === "light" || value === "dark" || value === "system") {
      return value;
    }
  } catch {
    // Private-mode storage refusal is not fatal: the default applies.
  }
  return "system";
}

/** Applies a preference to the document and persists it. */
export function applyTheme(preference: ThemePreference): void {
  setDarkAttribute(preference);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, preference);
  } catch {
    // Persisting is best-effort; the live attribute already changed.
  }
}

/**
 * Installs the stored preference and the system-change listener.
 *
 * The listener is always installed: the preference can change at runtime (the
 * Appearance row), and a listener attached only when the boot preference was
 * `system` would either ignore a later switch to `system` or override a later
 * explicit `light`/`dark` choice on the next OS change.
 */
export function installTheme(): () => void {
  setDarkAttribute(readTheme());
  if (typeof matchMedia === "undefined") {
    return () => {};
  }
  const query = matchMedia("(prefers-color-scheme: dark)");
  const onChange = (): void => {
    // Only the `system` preference follows the OS; an explicit choice wins.
    if (readTheme() === "system") setDarkAttribute("system");
  };
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * Applies one plugin-contributed theme (or clears it with `null`).
 *
 * CSS variables are applied synchronously for both light and dark selectors.
 * A declared wallpaper is loaded through `loadWallpaper` and installed only if
 * this call is still the latest selection when the request resolves.
 */
export async function applyAppearance(
  theme: CoreAppearanceTheme | null,
  loadWallpaper?: (
    themeId: string,
  ) => Promise<{ mediaType: string; contentBase64: string }>,
): Promise<void> {
  if (typeof document === "undefined") return;
  const generation = ++appearanceGeneration;
  clearAppearanceStyle();
  removeWallpaper();
  if (theme === null) {
    document.body?.removeAttribute(APPEARANCE_ATTRIBUTE);
    return;
  }
  const css = buildAppearanceCss(theme);
  if (css !== "") {
    const style = document.createElement("style");
    style.id = APPEARANCE_STYLE_ID;
    style.textContent = css;
    (document.head ?? document.body).appendChild(style);
    appearanceStyle = style;
  }
  document.body?.setAttribute(APPEARANCE_ATTRIBUTE, theme.id);
  if (theme.wallpaper === null || loadWallpaper === undefined) return;
  let data: { mediaType: string; contentBase64: string };
  try {
    data = await loadWallpaper(theme.id);
  } catch {
    return;
  }
  if (generation !== appearanceGeneration) return;
  if (!isSafeWallpaper(data)) return;
  const layer = document.createElement("div");
  layer.setAttribute(WALLPAPER_LAYER_ATTRIBUTE, "");
  layer.setAttribute("aria-hidden", "true");
  layer.style.backgroundImage = `url("data:${data.mediaType};base64,${data.contentBase64}")`;
  (document.body ?? document.documentElement).appendChild(layer);
  wallpaperLayer = layer;
  document.body?.setAttribute(WALLPAPER_ACTIVE_ATTRIBUTE, "");
}

/** Builds the validated light/dark CSS custom property rules for one theme. */
export function buildAppearanceCss(theme: CoreAppearanceTheme): string {
  const light = sanitizeVariables(
    theme.variables.light ?? theme.variables.dark ?? {},
  );
  const dark = sanitizeVariables(
    theme.variables.dark ?? theme.variables.light ?? {},
  );
  const lightDecl = declarations(light);
  const darkDecl = declarations(dark);
  if (lightDecl === "" && darkDecl === "") return "";
  return `body{${lightDecl}}body[data-ds-dark-theme]{${darkDecl}}`;
}

function sanitizeVariables(
  source: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(source)) {
    if (!SAFE_VARIABLE_NAME.test(name)) continue;
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (value === "" || !SAFE_CSS_VALUE.test(value)) continue;
    out[name] = value;
  }
  return out;
}

function declarations(vars: Readonly<Record<string, string>>): string {
  return Object.entries(vars)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
}

function isSafeWallpaper(data: {
  mediaType: string;
  contentBase64: string;
}): boolean {
  return (
    WALLPAPER_MEDIA_TYPES.has(data.mediaType) &&
    data.contentBase64 !== "" &&
    data.contentBase64.length <= MAX_WALLPAPER_BASE64_CHARS &&
    SAFE_BASE64.test(data.contentBase64)
  );
}

function clearAppearanceStyle(): void {
  if (appearanceStyle !== undefined) {
    removeElement(appearanceStyle);
    appearanceStyle = undefined;
    return;
  }
  const existing =
    typeof document !== "undefined" &&
    typeof document.getElementById === "function"
      ? document.getElementById(APPEARANCE_STYLE_ID)
      : null;
  if (existing !== null) removeElement(existing);
}

function removeWallpaper(): void {
  if (wallpaperLayer !== undefined) {
    removeElement(wallpaperLayer);
    wallpaperLayer = undefined;
  }
  document.body?.removeAttribute(WALLPAPER_ACTIVE_ATTRIBUTE);
}

function removeElement(element: HTMLElement): void {
  if (typeof element.remove === "function") {
    element.remove();
    return;
  }
  element.parentNode?.removeChild(element);
}

/** Sets the palette attribute the vendored token sheets key on. */
function setDarkAttribute(preference: ThemePreference): void {
  if (typeof document === "undefined") return;
  const systemDark =
    typeof matchMedia !== "undefined" &&
    matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = preference === "dark" || (preference === "system" && systemDark);
  document.body.toggleAttribute("data-ds-dark-theme", dark);
}
