// Host-side implementation of the out-of-repo plugin door (P2).
//
// `src/agentruntime/plugin/**` is an explicitly reviewed boundary, at the same
// level as `src/core/runtime_host.ts`: it is the only production code allowed
// to import a module whose specifier is computed at run time, because loading a
// plugin *is* importing a user path. Everything else in this package is pure
// validation and adaptation onto the Runtime's existing seams. Lifecycle is
// owned by the one Cordis host in `src/plugin/`; this package has no second
// runtime, event producer, teardown stack, or Agent construction.
//
// Public contract: `sdk/plugin/`. Discovery sources (built-in/global/project/
// declared) and the `opensac plugin` CLI land on top of this host.

export * from "./manifest.ts";
export * from "./discovery.ts";
export * from "./bootstrap.ts";
export * from "./loader.ts";
export * from "./adapters.ts";
export * from "./plugin_scope.ts";
export * from "./plugin_loader.ts";
export * from "./trust.ts";
export * from "./management.ts";
