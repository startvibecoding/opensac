// Live output-throughput meter for the TUI busy footer.
//
// The Agent owns the real token accounting and reports it once per turn
// (EVENT_USAGE), which is too coarse for a live speed. The TUI is a projection,
// so this meter derives a display-only estimate from the streamed text itself
// and averages it over a short sliding window. Nothing here feeds back into
// Agent/context accounting: the reported number must never be mistaken for the
// provider's usage.
//
// Tokens are approximated from characters: CJK and other non-ASCII runes cost
// about one token each, ASCII about four characters per token. Running the
// vendored BPE tokenizer inside the front-end process just to render a cosmetic
// number is neither worth the CPU nor the load cost.

/** Sliding window the live rate averages over. */
export const TOKEN_SPEED_WINDOW_MS = 2000;

/** Below this stream age the sample is too small to state a rate. */
const TOKEN_SPEED_MIN_ELAPSED_MS = 500;

interface Sample {
  at: number;
  tokens: number;
}

/**
 * Approximate tokens produced by one streamed chunk (display heuristic only).
 * The estimate is fractional on purpose: callers sum samples before dividing,
 * so rounding a tiny chunk must not drop its characters.
 */
export function estimateStreamTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp < 0x80) {
      ascii++;
      continue;
    }
    // A surrogate pair is one rune, not two.
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) i++;
    }
    wide++;
  }
  return wide + ascii / 4;
}

/** One live output-throughput window over streamed text. */
export class TokenSpeedMeter {
  readonly #samples: Sample[] = [];
  #startedAt: number | undefined;

  /** Records one streamed chunk; empty chunks are ignored. */
  record(text: string, now: number = Date.now()): void {
    const tokens = estimateStreamTokens(text);
    if (tokens <= 0) return;
    if (this.#startedAt === undefined) this.#startedAt = now;
    this.#samples.push({ at: now, tokens });
  }

  /** Drops every sample (a new run starts from an empty window). */
  reset(): void {
    this.#samples.length = 0;
    this.#startedAt = undefined;
  }

  /**
   * Output tokens per second over the last window, or undefined when the
   * stream has not run long enough yet or nothing streamed inside the window
   * (an idle tool call must not read as a 0 tok/s output rate).
   */
  rate(now: number = Date.now()): number | undefined {
    if (this.#startedAt === undefined) return undefined;
    this.#prune(now);
    if (this.#samples.length === 0) return undefined;
    const elapsed = now - this.#startedAt;
    if (elapsed < TOKEN_SPEED_MIN_ELAPSED_MS) return undefined;
    const span = Math.min(elapsed, TOKEN_SPEED_WINDOW_MS);
    let tokens = 0;
    for (const sample of this.#samples) tokens += sample.tokens;
    return tokens / (span / 1000);
  }

  /** Drops samples that have left the window. */
  #prune(now: number): void {
    const cutoff = now - TOKEN_SPEED_WINDOW_MS;
    let drop = 0;
    while (drop < this.#samples.length && this.#samples[drop].at <= cutoff) {
      drop++;
    }
    if (drop > 0) this.#samples.splice(0, drop);
  }
}

/**
 * One decimal under 10 tok/s, whole numbers above, empty when there is no live
 * rate to show. The unit is intentionally language-neutral shorthand.
 */
export function formatTokenSpeed(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return "";
  if (rate >= 10) return `${Math.round(rate)} tok/s`;
  return `${rate.toFixed(1)} tok/s`;
}
