import type { Candidate } from "./schema";

// The two comparisons saved next to every agent pick, drawn from the same frozen
// candidates (docs/research/agent-research-mode-v3.md): the strongest trend, a
// one-line rule that costs nothing, and a random pick. They're yardsticks only.

/**
 * How far the price is above its 50-day average, in the stock's own usual daily
 * swings (ATR), so a jumpy stock doesn't rank first just for being jumpy. The
 * screen's score can't rank candidates: every stock that passes scores 100.
 * Null when it can't be worked out.
 */
export function trendStrength(candidate: Pick<Candidate, "price" | "indicators">): number | null {
  const { sma50, atr14 } = (candidate.indicators ?? {}) as { sma50?: unknown; atr14?: unknown };
  if (typeof sma50 !== "number" || typeof atr14 !== "number" || !(sma50 > 0) || !(atr14 > 0)) return null;
  const strength = (candidate.price - sma50) / atr14;
  return Number.isFinite(strength) ? strength : null;
}

/** A new list, strongest trend first. Exact ties go by symbol; a stock with no strength goes last. */
export function strongestFirst<T extends Pick<Candidate, "symbol" | "price" | "indicators">>(candidates: readonly T[]): T[] {
  return candidates
    .map((candidate) => ({ candidate, strength: trendStrength(candidate) ?? -Infinity }))
    .sort((a, b) => (a.strength === b.strength ? 0 : b.strength - a.strength)
      || (a.candidate.symbol < b.candidate.symbol ? -1 : a.candidate.symbol > b.candidate.symbol ? 1 : 0))
    .map((x) => x.candidate);
}

/** Seeded random picks, as positions in the candidate list. The same stock can come up twice. */
export function baselineIndices(count: number, seed: number, picks: number) {
  let state = seed >>> 0;
  return Array.from({ length: picks }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * count);
  });
}
