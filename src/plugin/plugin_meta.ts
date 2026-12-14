// Package identity attached to a plugin's Cordis context.
//
// A plugin contribution that references a package-relative resource must never
// choose its own filesystem root. The loader mounts each package under a child
// context carrying this metadata, and the appearance service resolves resource
// paths against that host-owned root instead of a path supplied by the plugin.

import type { Context } from "@deepseek-ai/cordis";

/** Context metadata key for the contributing package identity. */
export const PLUGIN_PACKAGE_META = Symbol("opensac.pluginPackageMeta");

/** Host-owned identity of the package a plugin fiber was loaded from. */
export interface PluginPackageMeta {
  /** Plugin/package id. */
  id: string;
  /** Absolute package directory; empty for compiled-in capabilities. */
  dir: string;
  /** Discovery source (`builtin`, `global`, `project`, or `declared`). */
  source: string;
}

/** Reads the package identity inherited by one plugin context. */
export function pluginPackageMetaOf(
  ctx: Context,
): PluginPackageMeta | undefined {
  const value = (ctx as unknown as Record<PropertyKey, unknown>)[
    PLUGIN_PACKAGE_META
  ];
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record["id"] !== "string" ||
    typeof record["dir"] !== "string" ||
    typeof record["source"] !== "string"
  ) {
    return undefined;
  }
  return {
    id: record["id"],
    dir: record["dir"],
    source: record["source"],
  };
}
