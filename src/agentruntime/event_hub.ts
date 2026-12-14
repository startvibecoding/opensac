// The read-only multicast bus for canonical Runtime observation events.
//
// This is the P1c seam from docs/proposal/everything-is-a-plugin-proposal.md
// §6.2: the canonical Agent/Runtime event vocabulary becomes subscribable
// without any adapter wiring its own fan-out. Observers (renderers, statistics,
// audits, and later plugins) receive every canonical event exactly once, in
// order, and cannot rewrite it — the interception half of the event surface
// stays on the ordered hook chain (`hook_chain.ts`), so this bus only ever
// widens who can *see* a run, never who can *decide* one.
//
// `ExecutionRuntime.observeAgentEvent` is the single point where the Runtime
// consumes the canonical Agent event stream, so it is also the single publish
// point: one owner for observation, one ordering for every subscriber.
//
// Fault isolation follows proposal §11: a throwing observer is reported and
// skipped, never allowed to terminate a live Run.

import { type Event as AgentEvent } from "../agent/events.ts";

/** One read-only observation of a canonical Agent/Runtime event. */
export type RuntimeEventListener = (event: Readonly<AgentEvent>) => void;

/** Reports an observer fault; the bus keeps delivering to later observers. */
export type RuntimeEventErrorHandler = (error: unknown) => void;

/** Removes one listener registration. */
export type RuntimeEventUnsubscribe = () => void;

/**
 * The canonical observation bus of one run lifecycle.
 *
 * `publish` is allocation-free while nobody subscribes, and freezes exactly one
 * shallow clone per event once subscribers exist. The freeze is deliberately
 * shallow: nested payload objects are shared by reference and must be treated
 * as immutable by contract (a deep freeze on the hot event path is a cost
 * decision this seam does not need yet).
 */
export class RuntimeEventHub {
  readonly #listeners: RuntimeEventListener[] = [];
  #errorHandler: RuntimeEventErrorHandler | null = null;

  /** Number of registered listeners. */
  get size(): number {
    return this.#listeners.length;
  }

  /** True when no observer is registered. */
  get isEmpty(): boolean {
    return this.#listeners.length === 0;
  }

  /**
   * Registers one observer. The same listener cannot be registered twice: a
   * duplicate would double-count every event in statistics and audits.
   */
  subscribe(listener: RuntimeEventListener): RuntimeEventUnsubscribe {
    if (typeof listener !== "function") {
      throw new Error("runtime event listener must be a function");
    }
    if (this.#listeners.includes(listener)) {
      throw new Error("duplicate runtime event listener");
    }
    this.#listeners.push(listener);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#remove(listener);
    };
  }

  /** Installs the fault reporter used when an observer throws. */
  setErrorHandler(handler: RuntimeEventErrorHandler | null): void {
    this.#errorHandler = handler;
  }

  /**
   * Fans one canonical event out to every registered observer. With no
   * subscriber this returns before touching the event, so an unobserved run
   * keeps its exact previous cost profile and its events stay unfrozen.
   */
  publish(event: AgentEvent): void {
    if (this.#listeners.length === 0) return;
    // Snapshot first: a listener that (un)subscribes during delivery must not
    // change who receives this event.
    const listeners = [...this.#listeners];
    const observation: Readonly<AgentEvent> = Object.freeze({ ...event });
    for (const listener of listeners) {
      try {
        listener(observation);
      } catch (err) {
        this.#report(err);
      }
    }
  }

  /** Drops every registration (shutdown and test isolation). */
  clear(): void {
    this.#listeners.length = 0;
  }

  #remove(listener: RuntimeEventListener): void {
    const index = this.#listeners.indexOf(listener);
    if (index >= 0) this.#listeners.splice(index, 1);
  }

  #report(err: unknown): void {
    const handler = this.#errorHandler;
    if (handler === null) return;
    try {
      handler(err);
    } catch {
      // A broken fault reporter must not break the delivery loop either.
    }
  }
}

/**
 * A reversible registration handle for one contributor (an adapter build today,
 * a plugin in P2). Every listener added through the scope is tracked; releasing
 * the scope removes exactly its contributions in reverse registration order,
 * mirroring `HookScope` so uninstall semantics stay uniform across seams.
 * Releasing twice is a no-op.
 */
export class EventSubscriptionScope {
  readonly #hub: RuntimeEventHub;
  readonly #unsubscribes: RuntimeEventUnsubscribe[] = [];
  #released = false;

  private constructor(hub: RuntimeEventHub) {
    this.#hub = hub;
  }

  /** Builds a scope over one hub. */
  static create(hub: RuntimeEventHub): EventSubscriptionScope {
    return new EventSubscriptionScope(hub);
  }

  /** Registers one observer through this scope (tracked, reversible). */
  contribute(listener: RuntimeEventListener): void {
    if (this.#released) {
      throw new Error("event subscription scope already released");
    }
    this.#unsubscribes.push(this.#hub.subscribe(listener));
  }

  /** Removes this scope's subscriptions in reverse order; idempotent. */
  release(): void {
    if (this.#released) return;
    for (let i = this.#unsubscribes.length - 1; i >= 0; i--) {
      this.#unsubscribes[i]();
    }
    this.#unsubscribes.length = 0;
    this.#released = true;
  }

  /** True after {@link release}. */
  get released(): boolean {
    return this.#released;
  }
}
