import { type ProviderConfig } from "../config/mod.ts";
import { type Provider } from "./provider.ts";

/** Provider-level request defaults resolved from settings.json. */
export interface RequestDefaults {
  stopSequences: string[];
  userId: string;
  safetyCheck: string;
}

/** Optional provider interface accepting request defaults. */
export interface RequestDefaultsProvider {
  setRequestDefaults(defaults: RequestDefaults): void;
}

/**
 * Copies provider-level request options from the resolved provider preset into
 * providers that support them. Providers without the optional fields ignore them.
 */
export function applyRequestDefaults(
  p: Provider | undefined,
  cfg: ProviderConfig | null | undefined,
): void {
  if (p === undefined || cfg == null) return;
  const target = p as Partial<RequestDefaultsProvider>;
  if (typeof target.setRequestDefaults !== "function") return;
  target.setRequestDefaults({
    stopSequences: [...(cfg.stopSequences ?? [])],
    userId: cfg.userId ?? "",
    safetyCheck: cfg.safetyCheck ?? "",
  });
}
