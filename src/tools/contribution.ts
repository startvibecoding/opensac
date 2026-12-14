// Named, reversible registry contributions: the one registration door for tools.
//
// Built-in tools (`src/browser`, ACP's interactive tools) register through the
// same `RegistryContribution` shape that out-of-repo plugins will use in P2:
// same API, same guards, and only the loading source and trust level differ
// (the dogfood criterion of proposal §7). Every contribution carries a stable
// id and owns the exact inverse of what it registered, so releasing a
// contributor removes exactly its nodes and nothing else (proposal §6.3).
//
// This replaces the anonymous `RegistryPolicy.mutators` callback array, which
// stays as a documented migration bridge: it has no identity, no inverse, and
// no ordering guarantee, and `src/architecture` rejects new callers.
//
// The type lives beside `Registry` (its owner) so a tool package can declare a
// contribution without depending on `src/agentruntime`; the Runtime re-exports
// it from `agentruntime/registry.ts` as the door adapters and the future
// PluginLoader share.

import type { Registry } from "../tools/tool.ts";

/** One named tool contribution. */
export interface RegistryContribution {
  /** Stable identity; duplicates within one scope are rejected. */
  readonly id: string;
  /** Optional ordering within one scope: smaller registers earlier. */
  readonly order?: number;
  /** Registers this contribution's tools. */
  register(registry: Registry): void;
  /** Removes exactly the tools {@link register} added. */
  release(registry: Registry): void;
}

/**
 * A reversible registration handle for one contributor. Contributions apply in
 * `order` then declaration order; {@link release} removes them in reverse
 * registration order, mirroring `HookScope`/`EventSubscriptionScope` so
 * uninstall semantics stay uniform across every seam. Releasing twice is a
 * no-op.
 */
export class RegistryContributionScope {
  readonly #registry: Registry;
  readonly #contributions: RegistryContribution[] = [];
  #released = false;

  private constructor(registry: Registry) {
    this.#registry = registry;
  }

  /** Builds a scope over one registry. */
  static create(registry: Registry): RegistryContributionScope {
    return new RegistryContributionScope(registry);
  }

  /** Registers one contribution through this scope (tracked, reversible). */
  contribute(contribution: RegistryContribution): void {
    if (this.#released) {
      throw new Error("registry contribution scope already released");
    }
    if (
      contribution === null ||
      contribution === undefined ||
      typeof contribution.register !== "function"
    ) {
      throw new Error("registry contribution must implement register()");
    }
    for (const existing of this.#contributions) {
      if (existing.id === contribution.id) {
        throw new Error(
          `duplicate registry contribution id: ${contribution.id}`,
        );
      }
    }
    contribution.register(this.#registry);
    this.#contributions.push(contribution);
  }

  /** Removes this scope's contributions in reverse order; idempotent. */
  release(): void {
    if (this.#released) return;
    for (let i = this.#contributions.length - 1; i >= 0; i--) {
      this.#contributions[i].release(this.#registry);
    }
    this.#contributions.length = 0;
    this.#released = true;
  }

  /** True after {@link release}. */
  get released(): boolean {
    return this.#released;
  }

  /** Registered contribution ids in registration order (diagnostics/tests). */
  ids(): string[] {
    return this.#contributions.map((contribution) => contribution.id);
  }
}

/**
 * Applies contributions in deterministic order and returns the owning scope.
 * The caller decides how long the contributions live: a built-in build may
 * drop the scope (the tools live as long as the registry), while an adapter
 * that must revoke them later keeps it and calls {@link
 * RegistryContributionScope.release}.
 */
export function installRegistryContributions(
  registry: Registry,
  contributions: readonly RegistryContribution[] | undefined,
): RegistryContributionScope {
  const scope = RegistryContributionScope.create(registry);
  for (const contribution of orderedContributions(contributions)) {
    scope.contribute(contribution);
  }
  return scope;
}

/** Sorts by `order` then declaration index; never mutates the input. */
export function orderedContributions(
  contributions: readonly RegistryContribution[] | undefined,
): RegistryContribution[] {
  const list = (contributions ?? []).filter(
    (contribution) => contribution !== null && contribution !== undefined,
  );
  return list
    .map((contribution, index) => ({ contribution, index }))
    .sort((a, b) => {
      const ao = a.contribution.order ?? 0;
      const bo = b.contribution.order ?? 0;
      if (ao !== bo) return ao - bo;
      return a.index - b.index;
    })
    .map((entry) => entry.contribution);
}
