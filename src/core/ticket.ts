// One-time WebSocket tickets for the Core event stream (proposal §12.3 finding 2).
//
// The Core authenticates `/rpc` with an Authorization header, but a WebSocket
// upgrade cannot carry one: the browser `WebSocket` constructor accepts no
// headers, and Node's global `WebSocket` accepts none either. A password in a
// query string is not an acceptable substitute — URLs land in logs, history, and
// Referer headers — so an authenticated client exchanges its password once over
// `/rpc` for a short-lived, single-use ticket and presents that on the upgrade.
//
// The authority owns three properties and nothing else:
//
//   1. **Single use.** Consuming a ticket removes it, so a leaked URL cannot be
//      replayed after the fact.
//   2. **Short lived.** Expiry is wall-clock and deliberately tiny: a ticket
//      exists to survive the gap between an RPC round trip and a dial, not to be
//      a session credential. An expired ticket is simply gone.
//   3. **Client bound.** A ticket is minted for one client identity, so the
//      upgrade it authorizes is attributed to the same client that already holds
//      the password (proposal §12.3 finding 3), instead of a second generated
//      identity that trips the dispatcher's duplicate-subscription guard.
//
// It is transport state, not Runtime state: no session, run, or decision
// semantics live here, and the Core host owns exactly one instance.

/** The query parameter that carries a one-time ticket on the `/events` upgrade. */
export const CORE_TICKET_PARAM = "ticket" as const;

/**
 * Default ticket lifetime. Long enough for a browser to finish its RPC round
 * trip and dial, short enough that a ticket copied out of a URL is useless
 * almost immediately.
 */
export const DEFAULT_CORE_TICKET_TTL_MS = 60_000 as const;

/** A minted ticket, as returned to the client that asked for it. */
export interface CoreTicket {
  /** The opaque token the client presents on the upgrade. */
  readonly token: string;
  /** The client identity this ticket authorizes. */
  readonly clientId: string;
  /** Wall-clock milliseconds since the epoch after which the token is dead. */
  readonly expiresAt: number;
}

/** The result of minting one ticket, as the protocol projects it. */
export interface CoreTicketResult {
  ticket: string;
  clientId: string;
  expiresAt: number;
  /** Lifetime in milliseconds, so a client never has to guess the policy. */
  ttlMs: number;
}

/** Options for {@link CoreTicketAuthority}. */
export interface CoreTicketAuthorityOptions {
  /** Overrides the default lifetime; tests use a tiny value to force expiry. */
  ttlMs?: number;
  /** Injectable clock; tests advance it instead of waiting. */
  now?: () => number;
}

/** Mints and consumes one-time upgrade tickets for one Core listener. */
export class CoreTicketAuthority {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #tickets = new Map<
    string,
    { clientId: string; expiresAt: number }
  >();

  constructor(options: CoreTicketAuthorityOptions = {}) {
    const ttlMs = options.ttlMs ?? DEFAULT_CORE_TICKET_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Core ticket lifetime must be a positive number");
    }
    this.#ttlMs = ttlMs;
    this.#now = options.now ?? (() => Date.now());
  }

  /** The configured lifetime, reported to clients with every mint. */
  get ttlMs(): number {
    return this.#ttlMs;
  }

  /**
   * Mints one ticket for `clientId`.
   *
   * The identity is part of the ticket on purpose: the upgrade it authorizes is
   * attributed to the client that already proved it holds a password, so an RPC
   * channel and its event socket are one Core client.
   */
  issue(clientId: string): CoreTicket {
    this.#prune();
    const token = createTicketToken();
    const ticket: CoreTicket = {
      token,
      clientId,
      expiresAt: this.#now() + this.#ttlMs,
    };
    this.#tickets.set(token, {
      clientId: ticket.clientId,
      expiresAt: ticket.expiresAt,
    });
    return ticket;
  }

  /**
   * Consumes one ticket and returns the identity it authorizes, or undefined
   * when it is unknown, expired, or already used.
   *
   * Consumption is unconditional on success: a ticket that authorizes an upgrade
   * that then fails to complete is not retryable. A failed consumption is a
   * rejection, never a silent downgrade to an anonymous client.
   */
  consume(token: string): string | undefined {
    const entry = this.#tickets.get(token);
    if (entry === undefined) return undefined;
    this.#tickets.delete(token);
    if (entry.expiresAt <= this.#now()) return undefined;
    return entry.clientId;
  }

  /** Number of live (unexpired, unconsumed) tickets; diagnostics only. */
  get size(): number {
    this.#prune();
    return this.#tickets.size;
  }

  #prune(): void {
    const now = this.#now();
    for (const [token, entry] of this.#tickets) {
      if (entry.expiresAt <= now) this.#tickets.delete(token);
    }
  }
}

/** Creates a cryptographically random, URL-safe ticket token. */
export function createTicketToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let token = "";
  for (const byte of bytes) {
    token += byte.toString(16).padStart(2, "0");
  }
  return token;
}
