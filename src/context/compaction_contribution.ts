// The built-in compression capability's contribution contract.
//
// The compression implementation stays in `src/context/compaction.ts` and
// `src/agent/`; this seam only resolves the effective per-session settings from
// the active built-in plugin contribution. Keeping the interface here (rather
// than in the plugin module) avoids a cycle between `src/plugin/services.ts`
// and the built-in plugin module.

import type { Settings } from "../config/settings.ts";
import type { CompactionSettings } from "./compaction.ts";

/** Stable id of the compiled-in compression capability. */
export const COMPACTION_PLUGIN_ID = "builtin:compaction";

/** One compression-policy contribution from an active plugin. */
export interface CompactionContribution {
  readonly id: string;
  /** Resolves effective compression settings for one session. */
  resolve(settings: Settings | undefined): CompactionSettings;
}

/** The built-in, default-enabled compression policy. */
export const BUILTIN_COMPACTION_CONTRIBUTION: CompactionContribution = {
  id: COMPACTION_PLUGIN_ID,
  resolve(settings: Settings | undefined): CompactionSettings {
    const compaction = settings?.compaction;
    return {
      enabled: compaction?.enabled !== false,
      reserveTokens: compaction?.reserveTokens ?? 0,
      keepRecentTokens: compaction?.keepRecentTokens ?? 0,
      ...(compaction?.threshold === undefined
        ? {}
        : { threshold: compaction.threshold }),
      ...(compaction?.targetRatio === undefined
        ? {}
        : { targetRatio: compaction.targetRatio }),
      ...(compaction?.tokenizer === undefined
        ? {}
        : { tokenizer: compaction.tokenizer }),
      ...(compaction?.tokenizerModel === undefined
        ? {}
        : { tokenizerModel: compaction.tokenizerModel }),
      ...(compaction?.template === undefined
        ? {}
        : { template: compaction.template }),
    };
  },
};

/**
 * Resolves the effective compression settings through the active plugin
 * door. The built-in contribution is the fallback when a host did not mount
 * its compiled-in plugins (for example a unit-test construction path), so the
 * default-enabled compression behavior cannot disappear silently.
 */
export function compactionSettingsFromContributions(
  contributions: readonly CompactionContribution[] | null | undefined,
  settings: Settings | undefined,
): CompactionSettings {
  const active = contributions ?? [];
  const selected =
    active.find((entry) => entry.id === COMPACTION_PLUGIN_ID) ??
    active[0] ??
    BUILTIN_COMPACTION_CONTRIBUTION;
  return selected.resolve(settings);
}
