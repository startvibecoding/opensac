// Tests for the one-time WebSocket ticket authority (proposal §12.3 finding 2).
//
// The load-bearing properties are the three the authority claims: a ticket is
// spent on first use, it dies on its own clock, and it authorizes exactly the
// client identity it was minted for. Anything weaker would turn a URL into a
// reusable credential.

import { assertEquals, assert } from "../compat/assert.ts";
import {
  CoreTicketAuthority,
  DEFAULT_CORE_TICKET_TTL_MS,
  createTicketToken,
} from "./ticket.ts";
import { test } from "#testing";

function authority(ttlMs: number = DEFAULT_CORE_TICKET_TTL_MS): {
  tickets: CoreTicketAuthority;
  advance: (ms: number) => void;
} {
  let now = 1_000_000;
  const tickets = new CoreTicketAuthority({
    ttlMs,
    now: () => now,
  });
  return { tickets, advance: (ms: number) => (now += ms) };
}

test("a ticket authorizes its client once and is then spent", () => {
  const { tickets } = authority();
  const ticket = tickets.issue("webui-tab-1");
  assertEquals(ticket.clientId, "webui-tab-1");
  assertEquals(tickets.consume(ticket.token), "webui-tab-1");
  // The replay is the attack the single-use rule exists for: a URL copied out
  // of a log or a history entry must not open a second socket.
  assertEquals(tickets.consume(ticket.token), undefined);
  assertEquals(tickets.size, 0);
});

test("an expired ticket authorizes nothing", () => {
  const { tickets, advance } = authority(1_000);
  const ticket = tickets.issue("webui-tab-1");
  advance(1_001);
  assertEquals(tickets.consume(ticket.token), undefined);
  assertEquals(tickets.size, 0);
});

test("a ticket is alive for its whole lifetime and dies at the boundary", () => {
  const { tickets, advance } = authority(5_000);
  const ticket = tickets.issue("webui-tab-1");
  advance(4_999);
  assertEquals(tickets.consume(ticket.token), "webui-tab-1");

  const second = tickets.issue("webui-tab-1");
  advance(5_000);
  assertEquals(tickets.consume(second.token), undefined);
});

test("each ticket carries its own client identity", () => {
  const { tickets } = authority();
  const first = tickets.issue("webui-tab-1");
  const second = tickets.issue("webui-tab-2");
  assertEquals(tickets.consume(first.token), "webui-tab-1");
  assertEquals(tickets.consume(second.token), "webui-tab-2");
  // One client's ticket is never another client's credential.
  const third = tickets.issue("webui-tab-3");
  assertEquals(tickets.consume(`${third.token}x`), undefined);
});

test("an unknown or malformed token authorizes nothing", () => {
  const { tickets } = authority();
  tickets.issue("webui-tab-1");
  assertEquals(tickets.consume(""), undefined);
  assertEquals(tickets.consume("not-a-ticket"), undefined);
  assertEquals(tickets.consume("0".repeat(48)), undefined);
});

test("expired tickets are pruned instead of accumulating", () => {
  const { tickets, advance } = authority(1_000);
  for (let index = 0; index < 5; index++) {
    tickets.issue(`webui-tab-${index}`);
  }
  assertEquals(tickets.size, 5);
  advance(1_001);
  // Reading `size` prunes; a minted ticket after the sweep starts clean.
  assertEquals(tickets.size, 0);
  tickets.issue("webui-tab-6");
  assertEquals(tickets.size, 1);
});

test("the lifetime is reported to the client and must be positive", () => {
  const { tickets } = authority(12_345);
  assertEquals(tickets.ttlMs, 12_345);
  assertEquals(DEFAULT_CORE_TICKET_TTL_MS > 0, true);
  assertEquals(DEFAULT_CORE_TICKET_TTL_MS <= 300_000, true);
  assert(
    (() => {
      try {
        new CoreTicketAuthority({ ttlMs: 0 });
        return false;
      } catch {
        return true;
      }
    })(),
    "a zero lifetime would mint dead tickets",
  );
});

test("ticket tokens are unique and long enough to guess", () => {
  const seen = new Set<string>();
  for (let index = 0; index < 200; index++) {
    const token = createTicketToken();
    assertEquals(token.length, 48);
    assertEquals(/^[0-9a-f]+$/.test(token), true);
    seen.add(token);
  }
  assertEquals(seen.size, 200);
});
