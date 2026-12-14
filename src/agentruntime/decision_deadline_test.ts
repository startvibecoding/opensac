// Tests for the single decision-deadline owner.
//
// The load-bearing property is precedence: an adapter's negotiated value wins
// over settings, settings win over the product default, and an explicit
// negative value disables the deadline at either level. Every entry point asks
// this module, so a wrong precedence here would make a front end's countdown
// disagree with the terminal state the Runtime commits.

import { assertEquals, assert } from "../compat/assert.ts";
import {
  DEFAULT_DECISION_DEADLINE_MS,
  decisionDeadlineMillis,
  decisionDeadlineMsFromSettings,
  decisionRemainingMs,
  resolveDecisionDeadline,
} from "./decision_deadline.ts";
import { test } from "#testing";

const NOW = new Date("2026-10-15T12:00:00.000Z");

test("the product default is five minutes and carries an instant", () => {
  const deadline = resolveDecisionDeadline({ now: NOW });
  assertEquals(deadline.timeoutMs, DEFAULT_DECISION_DEADLINE_MS);
  assertEquals(deadline.source, "default");
  assertEquals(deadline.expiresAt?.toISOString(), "2026-10-15T12:05:00.000Z");
});

test("a negotiated value wins over settings and the default", () => {
  const deadline = resolveDecisionDeadline({
    requestedMs: 1_000,
    settingsMs: 2_000,
    now: NOW,
  });
  assertEquals(deadline.timeoutMs, 1_000);
  assertEquals(deadline.source, "requested");
  assertEquals(deadline.expiresAt?.getTime(), NOW.getTime() + 1_000);
});

test("settings win over the default when nothing was negotiated", () => {
  const deadline = resolveDecisionDeadline({ settingsMs: 7_000, now: NOW });
  assertEquals(deadline.timeoutMs, 7_000);
  assertEquals(deadline.source, "settings");
});

test("a negative value disables the deadline at either level", () => {
  for (const input of [
    { requestedMs: -1, settingsMs: 5_000 },
    { settingsMs: -1 },
  ]) {
    const deadline = resolveDecisionDeadline({ ...input, now: NOW });
    assertEquals(deadline.timeoutMs, 0);
    assertEquals(deadline.source, "none");
    assertEquals(deadline.expiresAt, undefined);
  }
});

test("zero means unset and falls through to the next level", () => {
  assertEquals(resolveDecisionDeadline({ requestedMs: 0 }).source, "default");
  assertEquals(
    resolveDecisionDeadline({ requestedMs: 0, settingsMs: 0 }).source,
    "default",
  );
});

test("a non-finite or absent value is ignored rather than trusted", () => {
  assertEquals(
    resolveDecisionDeadline({ requestedMs: Number.NaN, settingsMs: 3_000 })
      .source,
    "settings",
  );
  assertEquals(
    resolveDecisionDeadline({ settingsMs: Number.POSITIVE_INFINITY }).source,
    "default",
  );
});

test("the settings reader tolerates a missing or malformed section", () => {
  assertEquals(decisionDeadlineMsFromSettings(undefined), undefined);
  assertEquals(decisionDeadlineMsFromSettings({}), undefined);
  assertEquals(
    decisionDeadlineMsFromSettings({ decision: { timeoutMs: 12_000 } }),
    12_000,
  );
  assertEquals(
    decisionDeadlineMsFromSettings({
      decision: { timeoutMs: Number.NaN },
    }),
    undefined,
  );
  // A fractional millisecond value is truncated, never rounded up.
  assertEquals(
    decisionDeadlineMsFromSettings({ decision: { timeoutMs: 10.9 } }),
    10,
  );
});

test("remaining time is clamped at zero and absent without a deadline", () => {
  assertEquals(
    decisionRemainingMs(new Date(NOW.getTime() + 5_000), NOW),
    5_000,
  );
  assertEquals(decisionRemainingMs(new Date(NOW.getTime() - 5_000), NOW), 0);
  assertEquals(decisionRemainingMs(undefined, NOW), undefined);
  assertEquals(decisionRemainingMs("not-a-date", NOW), undefined);
});

test("a persisted deadline round-trips through its string form", () => {
  const expiresAt = new Date(NOW.getTime() + 60_000);
  assertEquals(decisionDeadlineMillis(expiresAt), expiresAt.getTime());
  assertEquals(
    decisionDeadlineMillis(expiresAt.toISOString()),
    expiresAt.getTime(),
  );
  assert(decisionDeadlineMillis("") === undefined);
});
