// Host-side capability registrations for built-in and standard Cordis plugins.
//
// This service is the OpenSAC extension surface for compiled-in capabilities.
// Each built-in plugin is an ordinary dsh-style Cordis plugin module: it exports
// `name`, `inject`, optional `Config`, and `apply(ctx, config)`, and registers
// its capability through `ctx.effect(() => ctx.opensacCapabilities.register(...))`.
// Cordis owns the lifecycle; unloading the plugin fiber removes the
// registration and its contributions.

import type { RegistryContribution } from "../tools/contribution.ts";
import type { ContextContribution } from "../contextfiles/contribution.ts";
import type { CompactionContribution } from "../context/compaction_contribution.ts";

/** Stable Cordis service name for compiled-in capability registrations. */
export const OPEN_SAC_CAPABILITIES_SERVICE = "opensacCapabilities";

/** Contribution kinds a compiled-in capability may declare. */
export type BuiltinContributionKind =
  | "tools"
  | "hooks"
  | "events"
  | "providers"
  | "cron"
  | "artifacts"
  | "skills"
  | "context"
  | "compaction";

/** One capability a built-in Cordis plugin registers while its fiber is active. */
export interface OpenSacCapabilityRegistration {
  /** Stable capability id, matching the Cordis plugin `name`. */
  id: string;
  contributes: readonly BuiltinContributionKind[];
  reason: string;
  /** Registry contributions this capability makes available to sessions. */
  registryContributions?: () => readonly RegistryContribution[];
  /** Context contributions this capability makes available to sessions. */
  contextContributions?: () => readonly ContextContribution[];
  /** Compression-policy contributions this capability makes available. */
  compactionContributions?: () => readonly CompactionContribution[];
}

/** The service built-in Cordis plugins inject to register capabilities. */
export interface OpenSacCapabilitiesService {
  /** Registers one capability; returns the disposer owned by the caller effect. */
  register(registration: OpenSacCapabilityRegistration): () => void;
  /** Every currently registered capability, in registration order. */
  list(): OpenSacCapabilityRegistration[];
  /** The tool contributions of every active capability, in order. */
  registryContributions(): RegistryContribution[];
  /** The context contributions of every active capability, in order. */
  contextContributions(): ContextContribution[];
  /** The compression-policy contributions of every active capability. */
  compactionContributions(): CompactionContribution[];
}

/** Creates the host capability service. */
export function createOpenSacCapabilitiesService(): OpenSacCapabilitiesService {
  const registrations = new Map<string, OpenSacCapabilityRegistration>();
  return {
    register(registration: OpenSacCapabilityRegistration): () => void {
      if (registrations.has(registration.id)) {
        throw new Error(
          `duplicate OpenSAC capability registration: ${registration.id}`,
        );
      }
      registrations.set(registration.id, registration);
      return () => {
        registrations.delete(registration.id);
      };
    },
    list(): OpenSacCapabilityRegistration[] {
      return [...registrations.values()];
    },
    registryContributions(): RegistryContribution[] {
      const out: RegistryContribution[] = [];
      for (const registration of registrations.values()) {
        out.push(...(registration.registryContributions?.() ?? []));
      }
      return out;
    },
    contextContributions(): ContextContribution[] {
      const out: ContextContribution[] = [];
      for (const registration of registrations.values()) {
        out.push(...(registration.contextContributions?.() ?? []));
      }
      return out;
    },
    compactionContributions(): CompactionContribution[] {
      const out: CompactionContribution[] = [];
      for (const registration of registrations.values()) {
        out.push(...(registration.compactionContributions?.() ?? []));
      }
      return out;
    },
  };
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    opensacCapabilities: OpenSacCapabilitiesService;
  }
}
