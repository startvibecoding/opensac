import { type ResolvedCoreConfig } from "./config.ts";
import { type CoreTicketAuthority, CORE_TICKET_PARAM } from "./ticket.ts";

/** The HTTP header carrying the Core password. */
export const CORE_AUTH_HEADER = "Authorization" as const;

/**
 * The HTTP header identifying one Core client across RPC and event sockets.
 *
 * It is owned here rather than in `client.ts` because both the client that sets
 * it and the server that reads it already depend on this module, and the server
 * must not import the client (the client already imports the server).
 */
export const CORE_CLIENT_ID_HEADER = "x-opensac-client-id" as const;

/**
 * The WebSocket subprotocol prefix that carries a client id on the `/events`
 * upgrade.
 *
 * A browser cannot set request headers on a WebSocket, so the identity a front
 * end already uses on its JSON-RPC channel travels as an offered subprotocol
 * instead: `new WebSocket(url, ["opensac-client-id.<id>"])`. The upgrade echoes
 * the token, and the server reads it back from the request headers. This is what
 * keeps one browser tab one Core client (proposal §12.3 finding 3).
 */
export const CORE_CLIENT_ID_SUBPROTOCOL_PREFIX = "opensac-client-id." as const;

/**
 * Extracts a client id offered as a WebSocket subprotocol. Returns an empty
 * string when the request offers no such token.
 */
export function extractSubprotocolClientId(request: Request): string {
  const offered = request.headers.get("sec-websocket-protocol") ?? "";
  for (const token of offered.split(",")) {
    const value = token.trim();
    if (value.startsWith(CORE_CLIENT_ID_SUBPROTOCOL_PREFIX)) {
      return value.slice(CORE_CLIENT_ID_SUBPROTOCOL_PREFIX.length).trim();
    }
  }
  return "";
}

/**
 * Extracts a one-time WebSocket ticket from the request query.
 *
 * A ticket is the only credential the Core accepts from a query string, and it
 * is accepted only on the `/events` upgrade: a password never travels this way
 * (proposal §12.3 finding 2).
 */
export function extractCoreTicket(request: Request): string {
  let query: URLSearchParams;
  try {
    query = new URL(request.url).searchParams;
  } catch {
    return "";
  }
  return query.get(CORE_TICKET_PARAM)?.trim() ?? "";
}

/** Extracts a password from the Core Bearer authentication header. */
export function extractCorePassword(request: Request): string {
  const value = request.headers.get(CORE_AUTH_HEADER)?.trim() ?? "";
  if (value === "") return "";

  // The authentication scheme is case-insensitive. Keep the value itself
  // opaque: a password is never interpreted as a URL or a protocol value.
  const separator = value.search(/[\t ]/);
  if (separator < 0) return "";
  const scheme = value.slice(0, separator);
  if (scheme.toLowerCase() !== "bearer") return "";

  const password = value.slice(separator).trim();
  return password;
}

/**
 * Authenticates a request against the resolved Core configuration.
 *
 * Passwords are accepted only from the Authorization header. In particular,
 * query parameters and request/JSON-RPC parameters are never consulted.
 */
export class CoreAuth {
  static authenticate(request: Request, config: ResolvedCoreConfig): boolean {
    if (!config.auth) return true;

    const password = extractCorePassword(request);
    if (password === "") return false;

    // Compare every configured value and combine the results without an
    // early return. This avoids making the number or position of a matching
    // password observable through an application-level short circuit.
    const encoder = new TextEncoder();
    const candidate = encoder.encode(password);
    let matched = 0;
    for (const configured of config.passwords) {
      if (
        typeof configured !== "string" ||
        configured === "" ||
        configured !== configured.trim()
      ) {
        continue;
      }
      const equal = constantTimeEqual(encoder.encode(configured), candidate);
      matched |= equal ? 1 : 0;
    }
    return matched === 1;
  }

  /**
   * Authenticates a WebSocket upgrade against the resolved configuration.
   *
   * The header path is unchanged; the difference is the fallback. A browser (and
   * Node's global `WebSocket`) cannot set an Authorization header on an upgrade,
   * so a client that already proved itself over `/rpc` may present the one-time
   * ticket `core.ticket` minted for it. The returned identity is the ticket's
   * client, which keeps the upgrade and the RPC channel one Core client
   * (proposal §12.3 finding 3); without a ticket there is no identity here and
   * the caller falls back to the subprotocol or a generated id.
   *
   * Rejection is always a rejection: a bad ticket never degrades into an
   * anonymous client, because that would hand an unauthorized caller a socket.
   */
  static authenticateUpgrade(
    request: Request,
    config: ResolvedCoreConfig,
    tickets?: CoreTicketAuthority,
  ): { authenticated: boolean; clientId?: string } {
    if (!config.auth) return { authenticated: true };
    if (CoreAuth.authenticate(request, config)) return { authenticated: true };
    if (tickets === undefined) return { authenticated: false };
    const ticket = extractCoreTicket(request);
    if (ticket === "") return { authenticated: false };
    const clientId = tickets.consume(ticket);
    if (clientId === undefined) return { authenticated: false };
    return { authenticated: true, clientId };
  }
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  // Include the length difference in the accumulator and visit the longer
  // input in full. This is a Web-API-only comparison suitable for a local
  // password boundary; it intentionally does not log either value.
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
