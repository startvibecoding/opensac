// Public appearance contract (`opensac/sdk/plugin/appearance.ts`).
//
// Appearance plugins contribute serializable theme definitions through the one
// Cordis plugin lifecycle. A contribution never carries executable CSS or a
// client script: it names structured color tokens or CSS custom properties,
// and optionally one package-relative image resource the host validates and
// serves through the Core resource interface.
//
// Versioning follows the plugin API policy: the host supports the explicit
// contract version range below and rejects anything outside it before the
// contribution enters the registry.

import type {} from "@deepseek-ai/cordis";

/** The appearance contract version this SDK implements. */
export const APPEARANCE_CONTRACT_VERSION = 1;

/** The newest appearance contract version this host accepts. */
export const APPEARANCE_CONTRACT_MAX_VERSION = APPEARANCE_CONTRACT_VERSION;

/** The oldest appearance contract version this host still accepts. */
export const APPEARANCE_CONTRACT_MIN_VERSION = 1;

/** Stable Cordis service name for appearance theme registration. */
export const OPEN_SAC_APPEARANCE_SERVICE = "opensacAppearance";

/** UI targets an appearance contribution may declare. */
export const APPEARANCE_TARGETS = ["webui"] as const;
export type AppearanceTarget = (typeof APPEARANCE_TARGETS)[number];

/** Color modes an appearance contribution may support. */
export const APPEARANCE_MODES = ["light", "dark", "system"] as const;
export type AppearanceMode = (typeof APPEARANCE_MODES)[number];

/** Declarative theme kinds. */
export const APPEARANCE_THEME_TYPES = [
  "palette",
  "wallpaper",
  "theme",
] as const;
export type AppearanceThemeType = (typeof APPEARANCE_THEME_TYPES)[number];

/** Image media types accepted for validated appearance resources. */
export const APPEARANCE_RESOURCE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

/** Maximum size of one appearance resource (wallpaper) in bytes. */
export const APPEARANCE_MAX_RESOURCE_BYTES = 4 * 1024 * 1024;

/** Maximum number of CSS variables one mode may override. */
export const APPEARANCE_MAX_VARIABLES_PER_MODE = 512;

/** Maximum character length of one CSS value. */
export const APPEARANCE_MAX_VALUE_CHARS = 512;

/** Structured color token keys and the OpenSAC CSS variable each maps to. */
export const APPEARANCE_COLOR_TOKEN_VARS = {
  background: "--osaw-alias-bg-base",
  surface: "--osaw-alias-bg-layer-1",
  surfaceAlt: "--osaw-alias-bg-layer-2",
  overlay: "--osaw-alias-bg-overlay",
  border: "--osaw-alias-border-l2",
  borderStrong: "--osaw-alias-border-l4",
  text: "--osaw-alias-label-primary",
  textSecondary: "--osaw-alias-label-secondary",
  textTertiary: "--osaw-alias-label-tertiary",
  accent: "--osaw-alias-brand-primary",
  accentText: "--osaw-alias-brand-text",
  accentFill: "--osaw-alias-button-primary-fill",
  accentFillHover: "--osaw-alias-button-primary-hover",
  error: "--osaw-alias-state-error-primary",
  success: "--osaw-alias-state-success-primary",
  warning: "--osaw-alias-state-warn-primary",
  sidebar: "--osaw-specific-sidebar-fill",
  bubble: "--osaw-specific-bubble",
  input: "--osaw-specific-input-major",
} as const;

/** One structured color token key. */
export type AppearanceColorToken = keyof typeof APPEARANCE_COLOR_TOKEN_VARS;

/** Structured semantic color overrides for one mode. */
export type AppearanceColorTokens = Partial<
  Record<AppearanceColorToken, string>
>;

/** CSS custom property overrides for each supported mode. */
export interface AppearanceVariables {
  light?: Readonly<Record<string, string>>;
  dark?: Readonly<Record<string, string>>;
}

/** Structured color token overrides for each supported mode. */
export interface AppearanceColors {
  light?: AppearanceColorTokens;
  dark?: AppearanceColorTokens;
}

/** Metadata for one host-validated package-relative image resource. */
export interface AppearanceResourceRef {
  /** Package-relative path; never an absolute path or URL. */
  path: string;
  /** Declared media type; must be one of the allowed image MIME types. */
  mediaType: string;
  /** Declared byte size; the host verifies the actual file matches. */
  bytes: number;
  /** Optional declared SHA-256 hex digest; the host verifies it when present. */
  sha256?: string;
  /** Optional intrinsic dimensions for UI aspect-ratio hints. */
  width?: number;
  height?: number;
  /** Optional accessible description of the wallpaper. */
  alt?: string;
}

/** Provenance and unsupported-feature details for adapted packages. */
export interface AppearanceCompatibility {
  /** Source manifest/theme format, for example `dsh-theme`. */
  format?: string;
  /** Source format version, for example `1`. */
  formatVersion?: string;
  /** Source package name, for example `dsh-theme-center`. */
  source?: string;
  /** Source package version. */
  sourceVersion?: string;
  /** Features present upstream that this host deliberately did not import. */
  unsupported?: readonly string[];
}

/** One appearance theme contributed by a plugin. */
export interface AppearanceContribution {
  /** Appearance contract version this contribution was written against. */
  contractVersion: number;
  /** Globally stable theme id. */
  id: string;
  /** Display name. */
  name: string;
  /** Human-readable description. */
  description?: string;
  /** Theme version. */
  version: string;
  /** UI targets this theme is valid for. */
  targets: readonly AppearanceTarget[];
  /** Declarative theme kind. */
  themeType: AppearanceThemeType;
  /** Light/dark/system modes this theme supports. */
  modes: readonly AppearanceMode[];
  /** CSS custom property overrides, keyed by mode. */
  variables?: AppearanceVariables;
  /** Structured semantic color overrides, keyed by mode. */
  colors?: AppearanceColors;
  /** Optional validated wallpaper resource. */
  wallpaper?: AppearanceResourceRef;
  /** Optional compatibility/provenance metadata. */
  compatibility?: AppearanceCompatibility;
}

/** The service OpenSAC provides for appearance contributions. */
export interface OpenSacAppearanceService {
  /**
   * Registers one theme. The registration is a reversible Cordis effect owned
   * by the calling plugin fiber and is removed when that fiber unloads.
   */
  register(contribution: AppearanceContribution): () => void;
  /** Currently registered themes, in registration order. */
  list(): readonly AppearanceContribution[];
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    opensacAppearance: OpenSacAppearanceService;
  }
}
