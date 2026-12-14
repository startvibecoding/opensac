// The one contribution door for built-in and future context providers.
//
// A context provider may only contribute read-only text assembled into the
// Runtime's existing extra-context input. It does not own prompts, sessions,
// storage, or the Agent loop.

import type { Settings } from "../config/settings.ts";

/** One named, read-only context contribution. */
export interface ContextContribution {
  readonly id: string;
  /** Builds the text this contribution adds for one session. */
  build(settings: Settings, workDir: string): string;
}

/** Builds contributions in registration order, preserving the existing text contract. */
export function buildContextContributions(
  settings: Settings,
  workDir: string,
  contributions: readonly ContextContribution[],
): string {
  let out = "";
  for (const contribution of contributions) {
    out += contribution.build(settings, workDir);
  }
  return out;
}
