// The WebUI's appearance preference (light / dark / system).
//
// This is browser display state, not a canonical Runtime fact: the Core's
// `settings.json` is untouched, and the choice only toggles the palette selector
// the vendored dsh theme reads (`body[data-ds-dark-theme]`), mirroring dsh's own
// `boot-theme` row. It persists in `localStorage`, which is where the proposal
// (§12.2) allows a front end to keep display/connection/draft state.

/** The three appearance preferences. */
export type ThemePreference = "light" | "dark" | "system";

/** The `localStorage` key the preference lives under. */
const STORAGE_KEY = "opensac.theme";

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

/** Installs the stored preference and the system-change listener. */
export function installTheme(): () => void {
  const preference = readTheme();
  setDarkAttribute(preference);
  if (preference !== "system" || typeof matchMedia === "undefined") {
    return () => {};
  }
  const query = matchMedia("(prefers-color-scheme: dark)");
  const onChange = (): void => setDarkAttribute("system");
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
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
