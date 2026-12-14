// Host-owned appearance registry (Cordis service).
//
// Built-in capabilities and third-party Cordis plugins register appearance
// themes through this one service. Registration is a reversible effect on the
// caller's Cordis fiber; unloading the plugin removes its themes and every
// resource reference. The service validates the serializable contribution and
// every referenced package-relative resource before it enters the registry, and
// it is the only code that reads those resource files.

import { createHash } from "node:crypto";
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  APPEARANCE_COLOR_TOKEN_VARS,
  APPEARANCE_CONTRACT_MAX_VERSION,
  APPEARANCE_CONTRACT_MIN_VERSION,
  APPEARANCE_CONTRACT_VERSION,
  APPEARANCE_MAX_RESOURCE_BYTES,
  APPEARANCE_MAX_VALUE_CHARS,
  APPEARANCE_MAX_VARIABLES_PER_MODE,
  APPEARANCE_MODES,
  APPEARANCE_RESOURCE_MEDIA_TYPES,
  APPEARANCE_TARGETS,
  APPEARANCE_THEME_TYPES,
  OPEN_SAC_APPEARANCE_SERVICE,
  type AppearanceColorToken,
  type AppearanceCompatibility,
  type AppearanceContribution,
  type AppearanceMode,
  type AppearanceResourceRef,
  type AppearanceTarget,
  type AppearanceThemeType,
  type OpenSacAppearanceService,
} from "../../sdk/plugin/appearance.ts";
import { isAbsolute, join, relative } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { pluginPackageMetaOf, type PluginPackageMeta } from "./plugin_meta.ts";

/** Raised when an appearance contribution fails host validation. */
export class AppearanceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppearanceValidationError";
  }
}

/** One host-validated resource referenced by a registered theme. */
export interface ValidatedAppearanceResource {
  /** Resolved absolute path; internal only and never serialized to clients. */
  readonly path: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly width?: number;
  readonly height?: number;
  readonly alt?: string;
}

/** One registered theme with its host-side ownership/resource metadata. */
export interface RegisteredAppearance {
  /** Normalized, serializable public contribution. */
  readonly contribution: AppearanceContribution;
  /** Owner plugin id. */
  readonly pluginId: string;
  /** Discovery source of the owner plugin. */
  readonly source: string;
  /** Merged CSS custom properties per mode (colors + variables). */
  readonly variables: {
    readonly light?: Readonly<Record<string, string>>;
    readonly dark?: Readonly<Record<string, string>>;
  };
  /** Internal resource metadata; only the host reads the file. */
  readonly wallpaper?: ValidatedAppearanceResource;
}

/** Resource bytes returned by the host after re-verification. */
export interface AppearanceResourceBytes {
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly data: Uint8Array;
}

/** Metadata supplied by the host for one registration call. */
export interface AppearanceRegistrationOwner {
  pluginId: string;
  source: string;
  packageMeta?: PluginPackageMeta;
}

const APPEARANCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const APPEARANCE_VARIABLE_PATTERN = /^--(?:osa|osaw)-[a-zA-Z0-9_-]+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UNSAFE_CSS_PATTERN =
  /(?:url\s*\(|expression\s*\(|@import|[;{}<>]|[\u0000-\u001f\u007f])/i;
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 1000;
const MAX_VERSION_CHARS = 64;
const MAX_KEY_CHARS = 128;
const MAX_COMPATIBILITY_FIELD_CHARS = 200;
const MAX_UNSUPPORTED_ITEMS = 32;

const SUPPORTED_MEDIA_TYPES = new Set<string>(APPEARANCE_RESOURCE_MEDIA_TYPES);

/**
 * Cordis service that owns registered appearance themes and validated
 * resources. It extends `Service` so Cordis tracks the calling plugin context,
 * giving each registration the right effect owner and package root.
 */
export class AppearanceService
  extends Service
  implements OpenSacAppearanceService
{
  private readonly entries = new Map<string, RegisteredAppearance>();

  constructor(ctx: Context) {
    super(ctx, OPEN_SAC_APPEARANCE_SERVICE);
  }

  /**
   * Registers one theme as a reversible effect on the calling plugin fiber.
   * The returned disposer unregisters the theme idempotently.
   */
  register(contribution: AppearanceContribution): () => void {
    const caller = this.ctx as Context;
    const meta = pluginPackageMetaOf(caller);
    const owner: AppearanceRegistrationOwner = {
      pluginId: meta?.id ?? caller.fiber?.name ?? "unknown",
      source: meta?.source ?? "unknown",
      ...(meta === undefined ? {} : { packageMeta: meta }),
    };
    const validated = validateAppearanceContribution(contribution, owner);
    const id = validated.contribution.id;
    if (this.entries.has(id)) {
      throw new AppearanceValidationError(
        `appearance theme id ${JSON.stringify(id)} is already registered`,
      );
    }
    const disposeEffect = caller.effect(() => {
      this.entries.set(id, validated);
      return () => {
        this.entries.delete(id);
      };
    });
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      disposeEffect?.();
    };
  }

  /** Public list of registered themes in registration order. */
  list(): readonly AppearanceContribution[] {
    return [...this.entries.values()].map((entry) => entry.contribution);
  }

  /** Internal registrations with ownership/resource metadata. */
  registrations(): RegisteredAppearance[] {
    return [...this.entries.values()];
  }

  /** Looks up one registered theme by id. */
  get(id: string): RegisteredAppearance | undefined {
    return this.entries.get(id);
  }

  /**
   * Reads and re-verifies one declared resource of a registered theme.
   * Arbitrary paths are never accepted; `themeId` + the fixed resource slot
   * are the only inputs.
   */
  readResource(themeId: string, slot: string): AppearanceResourceBytes {
    if (slot !== "wallpaper") {
      throw new AppearanceValidationError(
        `appearance resource ${JSON.stringify(slot)} is not supported`,
      );
    }
    const entry = this.entries.get(themeId);
    if (entry === undefined) {
      throw new AppearanceValidationError(
        `appearance theme ${JSON.stringify(themeId)} is not registered`,
      );
    }
    const resource = entry.wallpaper;
    if (resource === undefined) {
      throw new AppearanceValidationError(
        `appearance theme ${JSON.stringify(themeId)} has no wallpaper resource`,
      );
    }
    let data: Uint8Array;
    try {
      data = nodeRuntime.readFileSync(resource.path);
    } catch (err) {
      throw new AppearanceValidationError(
        `appearance wallpaper could not be read: ${errorText(err)}`,
      );
    }
    if (data.byteLength > APPEARANCE_MAX_RESOURCE_BYTES) {
      throw new AppearanceValidationError(
        `appearance wallpaper exceeds the ${APPEARANCE_MAX_RESOURCE_BYTES} byte limit`,
      );
    }
    if (data.byteLength !== resource.bytes) {
      throw new AppearanceValidationError(
        "appearance wallpaper changed size after registration",
      );
    }
    const digest = sha256Hex(data);
    if (digest !== resource.sha256) {
      throw new AppearanceValidationError(
        "appearance wallpaper changed after registration",
      );
    }
    return {
      mediaType: resource.mediaType,
      bytes: data.byteLength,
      sha256: digest,
      data,
    };
  }
}

/** Validates and normalizes one contribution for the host registry. */
export function validateAppearanceContribution(
  raw: unknown,
  owner: AppearanceRegistrationOwner,
): RegisteredAppearance {
  if (!isRecord(raw)) {
    throw new AppearanceValidationError(
      "appearance contribution must be an object",
    );
  }
  const contractVersion = raw["contractVersion"];
  if (
    typeof contractVersion !== "number" ||
    !Number.isInteger(contractVersion) ||
    contractVersion < APPEARANCE_CONTRACT_MIN_VERSION ||
    contractVersion > APPEARANCE_CONTRACT_MAX_VERSION
  ) {
    throw new AppearanceValidationError(
      `appearance contract version ${String(contractVersion)} is not supported; host supports ${APPEARANCE_CONTRACT_MIN_VERSION}..${APPEARANCE_CONTRACT_MAX_VERSION} (current ${APPEARANCE_CONTRACT_VERSION})`,
    );
  }
  const id = requiredString(raw, "id", MAX_ID_CHARS);
  if (!APPEARANCE_ID_PATTERN.test(id)) {
    throw new AppearanceValidationError(
      "appearance id must be lowercase and match [a-z0-9][a-z0-9._-]*",
    );
  }
  const name = requiredString(raw, "name", MAX_NAME_CHARS);
  const description = optionalString(raw, "description", MAX_DESCRIPTION_CHARS);
  const version = requiredString(raw, "version", MAX_VERSION_CHARS);
  const targets = parseTargets(raw["targets"]);
  const modes = parseModes(raw["modes"]);
  const themeType = parseThemeType(raw["themeType"]);
  const variables = parseVariables(raw["variables"]);
  const colors = parseColors(raw["colors"]);
  const merged = mergeVariables(variables, colors);
  const wallpaper = parseWallpaper(raw["wallpaper"], owner);
  const compatibility = parseCompatibility(raw["compatibility"]);

  const hasColorTokens = hasAnyVariables(merged);
  if (themeType === "palette") {
    if (wallpaper !== undefined) {
      throw new AppearanceValidationError(
        "palette appearance theme must not declare a wallpaper",
      );
    }
    if (!hasColorTokens) {
      throw new AppearanceValidationError(
        "palette appearance theme must declare color tokens or variables",
      );
    }
  } else if (wallpaper === undefined) {
    throw new AppearanceValidationError(
      `${themeType} appearance theme must declare a wallpaper resource`,
    );
  } else if (themeType === "theme" && !hasColorTokens) {
    throw new AppearanceValidationError(
      "theme appearance must declare color tokens or variables",
    );
  }

  const contribution: AppearanceContribution = {
    contractVersion,
    id,
    name,
    ...(description === undefined ? {} : { description }),
    version,
    targets,
    themeType,
    modes,
    ...(hasAnyVariables(variables) ? { variables } : {}),
    ...(hasAnyColors(colors) ? { colors } : {}),
    ...(raw["wallpaper"] === undefined || wallpaper === undefined
      ? {}
      : {
          wallpaper: publicResource(
            raw["wallpaper"] as AppearanceResourceRef,
            wallpaper,
          ),
        }),
    ...(compatibility === undefined ? {} : { compatibility }),
  };
  return {
    contribution,
    pluginId: owner.pluginId,
    source: owner.source,
    variables: merged,
    ...(wallpaper === undefined ? {} : { wallpaper }),
  };
}

function parseTargets(value: unknown): AppearanceTarget[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppearanceValidationError(
      "appearance targets must be a non-empty array",
    );
  }
  const out: AppearanceTarget[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new AppearanceValidationError("appearance target must be a string");
    }
    if (!(APPEARANCE_TARGETS as readonly string[]).includes(item)) {
      throw new AppearanceValidationError(
        `unsupported appearance target ${JSON.stringify(item)}; supported: ${APPEARANCE_TARGETS.join(", ")}`,
      );
    }
    if (!out.includes(item as AppearanceTarget))
      out.push(item as AppearanceTarget);
  }
  return out;
}

function parseModes(value: unknown): AppearanceMode[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppearanceValidationError(
      "appearance modes must be a non-empty array",
    );
  }
  const out: AppearanceMode[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !(APPEARANCE_MODES as readonly string[]).includes(item)
    ) {
      throw new AppearanceValidationError(
        `unsupported appearance mode ${JSON.stringify(item)}; supported: ${APPEARANCE_MODES.join(", ")}`,
      );
    }
    if (!out.includes(item as AppearanceMode)) out.push(item as AppearanceMode);
  }
  if (
    out.includes("system") &&
    (!out.includes("light") || !out.includes("dark"))
  ) {
    throw new AppearanceValidationError(
      "system mode requires both light and dark modes",
    );
  }
  return out;
}

function parseThemeType(value: unknown): AppearanceThemeType {
  if (
    typeof value !== "string" ||
    !(APPEARANCE_THEME_TYPES as readonly string[]).includes(value)
  ) {
    throw new AppearanceValidationError(
      `unsupported appearance themeType ${JSON.stringify(value)}; supported: ${APPEARANCE_THEME_TYPES.join(", ")}`,
    );
  }
  return value as AppearanceThemeType;
}

function parseVariables(value: unknown): {
  light?: Record<string, string>;
  dark?: Record<string, string>;
} {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new AppearanceValidationError(
      "appearance variables must be an object",
    );
  }
  const out: { light?: Record<string, string>; dark?: Record<string, string> } =
    {};
  for (const mode of ["light", "dark"] as const) {
    const raw = value[mode];
    if (raw === undefined) continue;
    if (!isRecord(raw)) {
      throw new AppearanceValidationError(
        `appearance variables.${mode} must be an object`,
      );
    }
    const entries = Object.entries(raw);
    if (entries.length > APPEARANCE_MAX_VARIABLES_PER_MODE) {
      throw new AppearanceValidationError(
        `appearance variables.${mode} exceeds ${APPEARANCE_MAX_VARIABLES_PER_MODE} entries`,
      );
    }
    const parsed: Record<string, string> = {};
    for (const [key, item] of entries) {
      if (
        key.length > MAX_KEY_CHARS ||
        !APPEARANCE_VARIABLE_PATTERN.test(key)
      ) {
        throw new AppearanceValidationError(
          `appearance variable ${JSON.stringify(key)} must use an --osa- or --osaw- name`,
        );
      }
      parsed[key] = validateCssValue(item, `variables.${mode}.${key}`);
    }
    out[mode] = parsed;
  }
  for (const key of Object.keys(value)) {
    if (key !== "light" && key !== "dark") {
      throw new AppearanceValidationError(
        `appearance variables has unsupported mode ${JSON.stringify(key)}`,
      );
    }
  }
  return out;
}

function parseColors(value: unknown): {
  light?: Record<string, string>;
  dark?: Record<string, string>;
} {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new AppearanceValidationError("appearance colors must be an object");
  }
  const out: { light?: Record<string, string>; dark?: Record<string, string> } =
    {};
  for (const mode of ["light", "dark"] as const) {
    const raw = value[mode];
    if (raw === undefined) continue;
    if (!isRecord(raw)) {
      throw new AppearanceValidationError(
        `appearance colors.${mode} must be an object`,
      );
    }
    const parsed: Record<string, string> = {};
    for (const [key, item] of Object.entries(raw)) {
      if (!(key in APPEARANCE_COLOR_TOKEN_VARS)) {
        throw new AppearanceValidationError(
          `unsupported appearance color token ${JSON.stringify(key)}`,
        );
      }
      parsed[key] = validateCssValue(item, `colors.${mode}.${key}`);
    }
    out[mode] = parsed;
  }
  for (const key of Object.keys(value)) {
    if (key !== "light" && key !== "dark") {
      throw new AppearanceValidationError(
        `appearance colors has unsupported mode ${JSON.stringify(key)}`,
      );
    }
  }
  return out;
}

function mergeVariables(
  variables: { light?: Record<string, string>; dark?: Record<string, string> },
  colors: { light?: Record<string, string>; dark?: Record<string, string> },
): { light?: Record<string, string>; dark?: Record<string, string> } {
  const out: { light?: Record<string, string>; dark?: Record<string, string> } =
    {};
  for (const mode of ["light", "dark"] as const) {
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries(colors[mode] ?? {})) {
      const cssVar = APPEARANCE_COLOR_TOKEN_VARS[key as AppearanceColorToken];
      if (cssVar !== undefined) merged[cssVar] = value;
    }
    for (const [key, value] of Object.entries(variables[mode] ?? {})) {
      merged[key] = value;
    }
    if (Object.keys(merged).length > 0) {
      if (Object.keys(merged).length > APPEARANCE_MAX_VARIABLES_PER_MODE) {
        throw new AppearanceValidationError(
          `appearance variables.${mode} exceeds ${APPEARANCE_MAX_VARIABLES_PER_MODE} entries`,
        );
      }
      out[mode] = merged;
    }
  }
  return out;
}

/** Reads the MIME type and byte size of a package-relative image resource. */
export function inspectAppearanceImageFile(
  packageDir: string,
  relativePath: string,
): { mediaType: string; bytes: number } {
  validateResourcePath(relativePath);
  if (packageDir === "") {
    throw new AppearanceValidationError(
      "appearance resource requires a package directory",
    );
  }
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = nodeRuntime.realPathSync(packageDir);
    realPath = nodeRuntime.realPathSync(join(packageDir, relativePath));
  } catch {
    throw new AppearanceValidationError(
      `appearance resource ${relativePath} does not exist inside the package`,
    );
  }
  const rel = relative(realRoot, realPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new AppearanceValidationError(
      "appearance resource path escapes the package directory",
    );
  }
  let stat;
  try {
    stat = nodeRuntime.statSync(realPath);
  } catch {
    throw new AppearanceValidationError(
      `appearance resource ${relativePath} cannot be read`,
    );
  }
  if (!stat.isFile) {
    throw new AppearanceValidationError(
      `appearance resource ${relativePath} is not a file`,
    );
  }
  const size = stat.size ?? 0;
  if (size <= 0 || size > APPEARANCE_MAX_RESOURCE_BYTES) {
    throw new AppearanceValidationError(
      `appearance resource ${relativePath} must be between 1 and ${APPEARANCE_MAX_RESOURCE_BYTES} bytes`,
    );
  }
  const data = nodeRuntime.readFileSync(realPath);
  const mediaType = sniffImageMediaType(data);
  if (mediaType === undefined) {
    throw new AppearanceValidationError(
      `appearance resource ${relativePath} is not a supported image`,
    );
  }
  return { mediaType, bytes: data.byteLength };
}

function validateResourcePath(declaredPath: string): void {
  if (
    declaredPath === "" ||
    declaredPath.includes("\u0000") ||
    declaredPath.includes("://") ||
    isAbsolute(declaredPath) ||
    /^[A-Za-z]:[\\/]/.test(declaredPath) ||
    declaredPath.split(/[\\/]/).some((part) => part === "..")
  ) {
    throw new AppearanceValidationError(
      "appearance resource path must be package-relative without '..' or URL schemes",
    );
  }
}

function parseWallpaper(
  value: unknown,
  owner: AppearanceRegistrationOwner,
): ValidatedAppearanceResource | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new AppearanceValidationError(
      "appearance wallpaper must be an object",
    );
  }
  const declaredPath = requiredString(value, "path", 400);
  validateResourcePath(declaredPath);
  const packageDir = owner.packageMeta?.dir ?? "";
  if (packageDir === "") {
    throw new AppearanceValidationError(
      "appearance resource requires a package directory",
    );
  }
  const declaredMediaType = requiredString(value, "mediaType", 100);
  if (!SUPPORTED_MEDIA_TYPES.has(declaredMediaType)) {
    throw new AppearanceValidationError(
      `appearance resource media type ${JSON.stringify(declaredMediaType)} is not allowed`,
    );
  }
  const declaredBytes = value["bytes"];
  if (
    typeof declaredBytes !== "number" ||
    !Number.isInteger(declaredBytes) ||
    declaredBytes <= 0
  ) {
    throw new AppearanceValidationError(
      "appearance resource bytes must be a positive integer",
    );
  }
  if (declaredBytes > APPEARANCE_MAX_RESOURCE_BYTES) {
    throw new AppearanceValidationError(
      `appearance resource exceeds the ${APPEARANCE_MAX_RESOURCE_BYTES} byte limit`,
    );
  }
  const expectedSha = optionalString(value, "sha256", 64);
  if (expectedSha !== undefined && !SHA256_PATTERN.test(expectedSha)) {
    throw new AppearanceValidationError(
      "appearance resource sha256 must be 64 lowercase hex characters",
    );
  }
  const width = optionalPositiveInteger(value, "width");
  const height = optionalPositiveInteger(value, "height");
  const alt = optionalString(value, "alt", 200);

  let realRoot: string;
  let realPath: string;
  try {
    realRoot = nodeRuntime.realPathSync(packageDir);
    realPath = nodeRuntime.realPathSync(join(packageDir, declaredPath));
  } catch {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} does not exist inside the package`,
    );
  }
  const rel = relative(realRoot, realPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new AppearanceValidationError(
      "appearance resource path escapes the package directory",
    );
  }
  let stat;
  try {
    stat = nodeRuntime.statSync(realPath);
  } catch {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} cannot be read`,
    );
  }
  if (!stat.isFile) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} is not a file`,
    );
  }
  if ((stat.size ?? 0) > APPEARANCE_MAX_RESOURCE_BYTES) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} exceeds the ${APPEARANCE_MAX_RESOURCE_BYTES} byte limit`,
    );
  }
  let data: Uint8Array;
  try {
    data = nodeRuntime.readFileSync(realPath);
  } catch (err) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} cannot be read: ${errorText(err)}`,
    );
  }
  if (data.byteLength !== declaredBytes) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} declared ${declaredBytes} bytes but is ${data.byteLength}`,
    );
  }
  const actualMediaType = sniffImageMediaType(data);
  if (actualMediaType === undefined) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} is not a supported image`,
    );
  }
  if (actualMediaType !== declaredMediaType) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} declares ${declaredMediaType} but is ${actualMediaType}`,
    );
  }
  const digest = sha256Hex(data);
  if (expectedSha !== undefined && expectedSha !== digest) {
    throw new AppearanceValidationError(
      `appearance resource ${declaredPath} sha256 does not match its contents`,
    );
  }
  return {
    path: realPath,
    mediaType: actualMediaType,
    bytes: data.byteLength,
    sha256: digest,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(alt === undefined ? {} : { alt }),
  };
}

function publicResource(
  raw: AppearanceResourceRef,
  validated: ValidatedAppearanceResource,
): AppearanceResourceRef {
  return {
    path: raw.path,
    mediaType: validated.mediaType,
    bytes: validated.bytes,
    sha256: validated.sha256,
    ...(validated.width === undefined ? {} : { width: validated.width }),
    ...(validated.height === undefined ? {} : { height: validated.height }),
    ...(validated.alt === undefined ? {} : { alt: validated.alt }),
  };
}

function parseCompatibility(
  value: unknown,
): AppearanceCompatibility | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new AppearanceValidationError(
      "appearance compatibility must be an object",
    );
  }
  const out: {
    format?: string;
    formatVersion?: string;
    source?: string;
    sourceVersion?: string;
    unsupported?: string[];
  } = {};
  for (const key of [
    "format",
    "formatVersion",
    "source",
    "sourceVersion",
  ] as const) {
    const parsed = optionalString(value, key, MAX_COMPATIBILITY_FIELD_CHARS);
    if (parsed !== undefined) out[key] = parsed;
  }
  const unsupported = value["unsupported"];
  if (unsupported !== undefined) {
    if (
      !Array.isArray(unsupported) ||
      unsupported.length > MAX_UNSUPPORTED_ITEMS
    ) {
      throw new AppearanceValidationError(
        "appearance compatibility.unsupported must be a bounded string array",
      );
    }
    const items: string[] = [];
    for (const item of unsupported) {
      if (
        typeof item !== "string" ||
        item.length > MAX_COMPATIBILITY_FIELD_CHARS
      ) {
        throw new AppearanceValidationError(
          "appearance compatibility.unsupported entries must be bounded strings",
        );
      }
      items.push(item);
    }
    out.unsupported = items;
  }
  return out;
}

function validateCssValue(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new AppearanceValidationError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > APPEARANCE_MAX_VALUE_CHARS) {
    throw new AppearanceValidationError(
      `${label} must be a non-empty string of at most ${APPEARANCE_MAX_VALUE_CHARS} characters`,
    );
  }
  if (UNSAFE_CSS_PATTERN.test(trimmed)) {
    throw new AppearanceValidationError(
      `${label} contains an unsafe CSS value`,
    );
  }
  return trimmed;
}

function sniffImageMediaType(data: Uint8Array): string | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    data.length >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    data.length >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hasAnyVariables(value: {
  light?: Record<string, string>;
  dark?: Record<string, string>;
}): boolean {
  return (
    Object.keys(value.light ?? {}).length > 0 ||
    Object.keys(value.dark ?? {}).length > 0
  );
}

function hasAnyColors(value: {
  light?: Record<string, string>;
  dark?: Record<string, string>;
}): boolean {
  return (
    Object.keys(value.light ?? {}).length > 0 ||
    Object.keys(value.dark ?? {}).length > 0
  );
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  maxChars: number,
): string {
  const raw = value[key];
  if (typeof raw !== "string") {
    throw new AppearanceValidationError(`appearance ${key} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > maxChars) {
    throw new AppearanceValidationError(
      `appearance ${key} must be a non-empty string of at most ${maxChars} characters`,
    );
  }
  return trimmed;
}

function optionalString(
  value: Record<string, unknown>,
  key: string,
  maxChars: number,
): string | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new AppearanceValidationError(`appearance ${key} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxChars) {
    throw new AppearanceValidationError(
      `appearance ${key} must be at most ${maxChars} characters`,
    );
  }
  return trimmed;
}

function optionalPositiveInteger(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new AppearanceValidationError(
      `appearance ${key} must be a positive integer`,
    );
  }
  return raw;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
