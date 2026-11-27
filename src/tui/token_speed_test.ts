// Live output-speed meter: exact clock arithmetic, no wall-clock sleeps.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import {
  TOKEN_SPEED_WINDOW_MS,
  TokenSpeedMeter,
  estimateStreamTokens,
  formatTokenSpeed,
} from "./token_speed.ts";
import { test } from "#testing";

function near(actual: number | undefined, expected: number): void {
  assert(actual !== undefined, "expected a live rate");
  assert(
    Math.abs(actual - expected) < 1e-9,
    `expected ${expected} tok/s, got ${actual}`,
  );
}

test("estimateStreamTokens approximates ASCII and CJK", () => {
  assertEquals(estimateStreamTokens(""), 0);
  assertEquals(estimateStreamTokens("abcd"), 1);
  assertEquals(estimateStreamTokens("a"), 0.25);
  // CJK costs about one token per rune.
  assertEquals(estimateStreamTokens("你好"), 2);
  // A surrogate pair is one rune, not two.
  assertEquals(estimateStreamTokens("😀"), 1);
  assertEquals(estimateStreamTokens("ab你"), 1.5);
});

test("meter stays silent until the stream has run long enough", () => {
  const meter = new TokenSpeedMeter();
  assertEquals(meter.rate(0), undefined);
  meter.record("abcd", 0);
  assertEquals(meter.rate(100), undefined);
  assertEquals(meter.rate(499), undefined);
});

test("meter averages streamed output over the slide window", () => {
  const meter = new TokenSpeedMeter();
  // 1 token every 200 ms for 1 s: 5 tokens over a 1 s span.
  for (let i = 0; i <= 4; i++) meter.record("abcd", i * 200);
  near(meter.rate(1000), 5);
  // Still inside the window, nothing new: the rate is the average since the
  // stream started, so it decays as the output stalls.
  near(meter.rate(1500), 5 * (1000 / 1500));
});

test("meter forgets samples that left the window and goes quiet", () => {
  const meter = new TokenSpeedMeter();
  meter.record("abcd", 0);
  meter.record("abcde", TOKEN_SPEED_WINDOW_MS);
  // The first sample is outside the window; the second is a lone 1.25 tokens.
  near(
    meter.rate(TOKEN_SPEED_WINDOW_MS),
    (1.25 / TOKEN_SPEED_WINDOW_MS) * 1000,
  );
  // An idle tool call must not read as 0 tok/s: nothing streamed, no rate.
  assertEquals(meter.rate(TOKEN_SPEED_WINDOW_MS * 2), undefined);
});

test("reset drops the current window", () => {
  const meter = new TokenSpeedMeter();
  meter.record("abcd", 0);
  assertEquals(meter.rate(100), undefined);
  meter.record("abcd", 1000);
  assert(meter.rate(1500) !== undefined);
  meter.reset();
  assertEquals(meter.rate(2000), undefined);
});

test("formatTokenSpeed renders a compact live reading", () => {
  assertEquals(formatTokenSpeed(undefined), "");
  assertEquals(formatTokenSpeed(0), "");
  assertEquals(formatTokenSpeed(Number.NaN), "");
  assertEquals(formatTokenSpeed(3.24), "3.2 tok/s");
  assertEquals(formatTokenSpeed(9.99), "10.0 tok/s");
  assertEquals(formatTokenSpeed(123.4), "123 tok/s");
  assertStringIncludes(formatTokenSpeed(42), "tok/s");
});
