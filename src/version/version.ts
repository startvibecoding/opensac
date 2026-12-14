//
// Package version contains the product version shared by every entry point.
// Release builds replace `version` through a build-time constant; source builds
// use embedded VCS information when available and always expose a non-empty
// value.

/** Replaced in release builds. Empty is intentional. */
import { runtime } from "../platform/runtime.ts";

/** Replaced by the release bundle's esbuild `define`. Undefined in source. */
declare const __OPENSAC_BUILD_VERSION__: string | undefined;

export let version = "";

/** Sets the build version (mirrors assigning the Go package var in tests). */
export function setVersion(value: string): void {
  version = value;
}

export function current(): string {
  const value = version.trim();
  if (value !== "") return value;

  // A bundled build carries its own release version. Reading it from esbuild's
  // define instead of mutating process.env keeps the identity of a parent
  // installed process from leaking into source commands its tools spawn.
  const compiled =
    typeof __OPENSAC_BUILD_VERSION__ === "string"
      ? __OPENSAC_BUILD_VERSION__.trim()
      : "";
  if (compiled !== "" && compiled !== "(devel)") return compiled;

  const buildVersion = runtime.env.get("OPENSAC_BUILD_VERSION")?.trim() ?? "";
  if (buildVersion !== "" && buildVersion !== "(devel)") return buildVersion;

  const revision = runtime.env.get("OPENSAC_VCS_REVISION")?.trim() ?? "";
  const modified = runtime.env.get("OPENSAC_VCS_MODIFIED")?.trim() ?? "";
  if (revision !== "") {
    return modified === "true" ? `${revision}-dirty` : revision;
  }
  return "unknown";
}
