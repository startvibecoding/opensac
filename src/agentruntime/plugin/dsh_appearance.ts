// Conservative dsh appearance adapter.
//
// Real dsh appearance packages are usually browser plugins: their `dsh.client`
// half injects private DSH client services and runs arbitrary client JavaScript
// through dsh's module loader. OpenSAC does not execute that code and does not
// fake DSH's UI services. Instead this adapter recognizes a narrow declarative
// subset:
//
//   package.json -> `dsh.appearance` / `dsh.themes` / `dsh.theme`
//   -> JSON file(s) or inline objects in the `dsh-theme` v1 format
//   -> validated AppearanceContribution(s)
//
// A detected appearance package with no declarative themes is reported as
// incompatible with a concrete reason (never silently active). A package that
// also ships a client half keeps its declarative theme, while the compatibility
// metadata records the unsupported client services so the UI can explain the
// boundary honestly.

import { isAbsolute, join, relative } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  APPEARANCE_CONTRACT_VERSION,
  type AppearanceContribution,
  type AppearanceResourceRef,
} from "../../../sdk/plugin/appearance.ts";
import { inspectAppearanceImageFile } from "../../plugin/appearance.ts";

/** Prefix used for rejected DSH appearance compatibility reasons. */
export const DSH_APPEARANCE_INCOMPATIBLE_PREFIX =
  "incompatible DSH appearance plugin: ";

/** One declarative theme found inside a dsh package. */
export interface DshAppearanceInspection {
  /** True when the package signals that it is a DSH appearance/theme plugin. */
  readonly isAppearancePlugin: boolean;
  /** Declarative themes converted for OpenSAC. */
  readonly contributions: AppearanceContribution[];
  /** Reasons no theme could be imported (incompatibility diagnostics). */
  readonly incompatibleReasons: string[];
  /** Non-fatal unsupported upstream features retained as metadata. */
  readonly unsupported: string[];
}

const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const APPEARANCE_KEYWORDS = new Set([
  "theme",
  "theming",
  "wallpaper",
  "wallpapers",
  "appearance",
  "skin",
  "ui-theme",
]);
const DSH_THEME_CLIENT_SERVICE = "@deepseek-ai/dsh-client-ui-theme";

/**
 * Inspects one package directory without importing or executing any package
 * code. Reads only package.json and explicitly referenced declarative JSON
 * files plus their image resources.
 */
export function inspectDshAppearancePackage(input: {
  dir: string;
  pluginId: string;
}): DshAppearanceInspection {
  const packageJson = readPackageJson(input.dir);
  if (packageJson === undefined) {
    return emptyInspection(false);
  }
  const dsh = isRecord(packageJson["dsh"]) ? packageJson["dsh"] : undefined;
  const client =
    dsh !== undefined && isRecord(dsh["client"]) ? dsh["client"] : undefined;
  const clientInject = stringArray(client?.["inject"]);
  const packageName =
    typeof packageJson["name"] === "string"
      ? packageJson["name"].trim()
      : input.pluginId;
  const packageVersion =
    typeof packageJson["version"] === "string"
      ? packageJson["version"].trim()
      : "1.0.0";
  const keywords = stringArray(packageJson["keywords"]).map((keyword) =>
    keyword.toLowerCase(),
  );
  const themeClientDependency =
    clientInject.includes(DSH_THEME_CLIENT_SERVICE) ||
    hasDependency(packageJson, DSH_THEME_CLIENT_SERVICE);
  const declarativeSpecs = collectDeclarativeSpecs(dsh);
  const hasAppearanceKeyword = keywords.some((keyword) =>
    APPEARANCE_KEYWORDS.has(keyword),
  );
  // A client plugin that merely injects the theme service (for example a
  // plugin market that reads the active theme) is not an appearance plugin.
  // Only explicit declarative theme specs or appearance-themed package
  // keywords classify a package here.
  const isAppearancePlugin =
    declarativeSpecs.length > 0 || hasAppearanceKeyword;
  if (!isAppearancePlugin) {
    return emptyInspection(false);
  }

  const contributions: AppearanceContribution[] = [];
  const reasons: string[] = [];
  const unsupported: string[] = [];
  if (clientInject.length > 0) {
    unsupported.push(`DSH client injection: ${clientInject.join(", ")}`);
  }
  if (
    themeClientDependency &&
    !clientInject.includes(DSH_THEME_CLIENT_SERVICE)
  ) {
    unsupported.push(`DSH client dependency: ${DSH_THEME_CLIENT_SERVICE}`);
  }
  if (client !== undefined) {
    unsupported.push("DSH client JavaScript bundle is not executed by OpenSAC");
  }

  for (const spec of declarativeSpecs) {
    try {
      const converted = convertSpec(
        spec,
        input.dir,
        input.pluginId,
        packageName,
        packageVersion,
      );
      for (const contribution of converted) {
        contributions.push(withUnsupported(contribution, unsupported));
      }
    } catch (err) {
      reasons.push(errorText(err));
    }
  }

  if (contributions.length === 0 && reasons.length === 0) {
    reasons.push(
      `${DSH_APPEARANCE_INCOMPATIBLE_PREFIX}requires DSH client UI services (${describeClientRequirements(
        clientInject,
        themeClientDependency,
      )}) and client JavaScript that OpenSAC does not execute`,
    );
  } else if (contributions.length === 0) {
    reasons[0] = `${DSH_APPEARANCE_INCOMPATIBLE_PREFIX}${reasons[0]}`;
  }
  return {
    isAppearancePlugin,
    contributions,
    incompatibleReasons: reasons,
    unsupported,
  };
}

function emptyInspection(isAppearancePlugin: boolean): DshAppearanceInspection {
  return {
    isAppearancePlugin,
    contributions: [],
    incompatibleReasons: [],
    unsupported: [],
  };
}

function collectDeclarativeSpecs(
  dsh: Record<string, unknown> | undefined,
): unknown[] {
  if (dsh === undefined) return [];
  const specs: unknown[] = [];
  for (const key of ["appearance", "themes", "theme"]) {
    const value = dsh[key];
    if (value !== undefined) specs.push(value);
  }
  return specs;
}

function convertSpec(
  spec: unknown,
  packageDir: string,
  pluginId: string,
  packageName: string,
  packageVersion: string,
): AppearanceContribution[] {
  if (typeof spec === "string") {
    const loaded = readDeclarativeJson(packageDir, spec);
    if (Array.isArray(loaded)) {
      return loaded.flatMap((entry) =>
        convertSpec(entry, packageDir, pluginId, packageName, packageVersion),
      );
    }
    return [
      convertDescriptor(
        loaded,
        packageDir,
        pluginId,
        packageName,
        packageVersion,
      ),
    ];
  }
  if (Array.isArray(spec)) {
    return spec.flatMap((entry) =>
      convertSpec(entry, packageDir, pluginId, packageName, packageVersion),
    );
  }
  return [
    convertDescriptor(spec, packageDir, pluginId, packageName, packageVersion),
  ];
}

function convertDescriptor(
  raw: unknown,
  packageDir: string,
  pluginId: string,
  packageName: string,
  packageVersion: string,
): AppearanceContribution {
  if (!isRecord(raw)) {
    throw new Error("declarative dsh theme must be an object");
  }
  const format = raw["format"];
  if (format !== "dsh-theme") {
    throw new Error(
      `unsupported declarative theme format ${JSON.stringify(format)}; supported: dsh-theme`,
    );
  }
  const formatVersion = raw["version"];
  if (formatVersion !== 1) {
    throw new Error(
      `unsupported dsh-theme version ${JSON.stringify(formatVersion)}; supported: 1`,
    );
  }
  const rawId = requiredString(raw, "id");
  if (!THEME_ID_PATTERN.test(rawId)) {
    throw new Error(
      "dsh-theme id must be lowercase and match [a-z0-9][a-z0-9._-]*",
    );
  }
  const name = requiredString(raw, "name");
  const description =
    typeof raw["description"] === "string"
      ? raw["description"].trim()
      : undefined;
  const colorScheme = raw["colorScheme"];
  if (colorScheme !== "light" && colorScheme !== "dark") {
    throw new Error("dsh-theme colorScheme must be light or dark");
  }
  const tokensRaw = raw["tokens"];
  if (!isRecord(tokensRaw) || Object.keys(tokensRaw).length === 0) {
    throw new Error("dsh-theme tokens must be a non-empty object");
  }
  const variables: Record<string, string> = {};
  for (const [token, value] of Object.entries(tokensRaw)) {
    if (typeof value !== "string") {
      throw new Error(`dsh-theme token ${token} must be a string`);
    }
    const mapped = mapDshTokenName(token);
    if (mapped === undefined) {
      throw new Error(
        `unsupported dsh-theme token ${JSON.stringify(token)}; expected --dsw-*, --dsh-*, --osa-*, or --osaw-*`,
      );
    }
    variables[mapped] = value;
  }
  const wallpaper = parseDescriptorWallpaper(raw["wallpaper"], packageDir);
  const contribution: AppearanceContribution = {
    contractVersion: APPEARANCE_CONTRACT_VERSION,
    id: `${pluginId}.${rawId}`,
    name,
    ...(description === undefined || description === "" ? {} : { description }),
    version: packageVersion === "" ? "1.0.0" : packageVersion,
    targets: ["webui"],
    themeType: wallpaper === undefined ? "palette" : "theme",
    modes: [colorScheme],
    variables: { [colorScheme]: variables },
    ...(wallpaper === undefined ? {} : { wallpaper }),
    compatibility: {
      format: "dsh-theme",
      formatVersion: "1",
      source: packageName,
      sourceVersion: packageVersion,
    },
  };
  return contribution;
}

function parseDescriptorWallpaper(
  value: unknown,
  packageDir: string,
): AppearanceResourceRef | undefined {
  if (value === undefined) return undefined;
  let path = "";
  let alt: string | undefined;
  if (typeof value === "string") {
    path = value.trim();
  } else if (isRecord(value) && typeof value["path"] === "string") {
    path = value["path"].trim();
    if (typeof value["alt"] === "string") alt = value["alt"].trim();
  } else {
    throw new Error("dsh-theme wallpaper must be a package-relative path");
  }
  if (path === "") {
    throw new Error("dsh-theme wallpaper path must be non-empty");
  }
  const metadata = inspectAppearanceImageFile(packageDir, path);
  return {
    path,
    mediaType: metadata.mediaType,
    bytes: metadata.bytes,
    ...(alt === undefined || alt === "" ? {} : { alt }),
  };
}

function withUnsupported(
  contribution: AppearanceContribution,
  unsupported: readonly string[],
): AppearanceContribution {
  if (unsupported.length === 0) return contribution;
  return {
    ...contribution,
    compatibility: {
      ...(contribution.compatibility ?? {}),
      unsupported: [...unsupported],
    },
  };
}

function mapDshTokenName(token: string): string | undefined {
  if (token.startsWith("--dsw-")) {
    return `--osaw-${token.slice("--dsw-".length)}`;
  }
  if (token.startsWith("--dsh-")) {
    return `--osa-${token.slice("--dsh-".length)}`;
  }
  if (token.startsWith("--osa-") || token.startsWith("--osaw-")) {
    return token;
  }
  return undefined;
}

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(
      nodeRuntime.readTextFileSync(join(dir, "package.json")),
    );
    return isRecord(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function readDeclarativeJson(
  packageDir: string,
  relativePath: string,
): unknown {
  const rel = relativePath.trim();
  if (
    rel === "" ||
    rel.includes("\u0000") ||
    rel.includes("://") ||
    isAbsolute(rel) ||
    /^[A-Za-z]:[\\/]/.test(rel) ||
    rel.split(/[\\/]/).some((part) => part === "..")
  ) {
    throw new Error(
      `declarative theme path ${JSON.stringify(relativePath)} must be package-relative without '..' or URL schemes`,
    );
  }
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = nodeRuntime.realPathSync(packageDir);
    realPath = nodeRuntime.realPathSync(join(packageDir, rel));
  } catch {
    throw new Error(
      `declarative theme file ${JSON.stringify(relativePath)} does not exist inside the package`,
    );
  }
  const relReal = relative(realRoot, realPath);
  if (relReal === "" || relReal.startsWith("..") || isAbsolute(relReal)) {
    throw new Error(
      `declarative theme file ${JSON.stringify(relativePath)} escapes the package directory`,
    );
  }
  try {
    return JSON.parse(nodeRuntime.readTextFileSync(realPath));
  } catch (err) {
    throw new Error(
      `declarative theme file ${JSON.stringify(relativePath)} is not valid JSON: ${errorText(err)}`,
    );
  }
}

function hasDependency(
  packageJson: Record<string, unknown>,
  name: string,
): boolean {
  for (const field of [
    "dependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const deps = packageJson[field];
    if (isRecord(deps) && deps[name] !== undefined) return true;
  }
  return false;
}

function describeClientRequirements(
  clientInject: readonly string[],
  themeClientDependency: boolean,
): string {
  const services = new Set(clientInject);
  if (themeClientDependency) services.add(DSH_THEME_CLIENT_SERVICE);
  return services.size === 0
    ? "unknown DSH client services"
    : [...services].join(", ");
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const raw = value[key];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`dsh-theme ${key} must be a non-empty string`);
  }
  return raw.trim();
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
