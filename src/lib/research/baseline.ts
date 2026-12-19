import type { PriceBar } from "@/lib/indicators";
import { simulate, type Period, type Trade, type ValidationConfig } from "@/lib/backtest/engine";
import { screen, type ScreenSignal } from "@/lib/screen/rules";

// Signals for research runs: the rule's own, computed once per bar, and a
// random-entry baseline that keeps everything else the same.

/** The rule's signal on every bar, each computed from bars 0..i only. */
export function precompute(bars: readonly PriceBar[], rule: (prefix: readonly PriceBar[]) => ScreenSignal = screen): ScreenSignal[] {
  return bars.map((_, i) => rule(bars.slice(0, i + 1)));
}

/**
 * Whether a bar could have produced an entry at all: enough history, a
 * positive ATR, and a stop above zero. Only the rule's three checks decide
 * which of these bars it enters; the baseline enters them at random.
 */
export function canEnter(s: ScreenSignal): boolean {
  return s.failedRule !== "insufficient-history-or-volatility" && s.failedRule !== "nonpositive-stop" && s.indicators.atr14 !== null;
}

/** Bars that could enter, and how many of them the rule actually signals. */
export function signalCounts(signals: readonly ScreenSignal[]): { possible: number; signalled: number } {
  let possible = 0, signalled = 0;
  for (const s of signals) {
    if (!canEnter(s)) continue;
    possible++;
    if (s.passed) signalled++;
  }
  return { possible, signalled };
}

/** A small, fast, seedable generator (mulberry32). Same seed, same sequence. */
export function rng(seed: number): () => number {
  if (!Number.isInteger(seed)) throw new Error("Seed must be an integer.");
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The rule's trades, from precomputed signals. Same result as backtest() with the rule. */
export function ruleTrades(bars: readonly PriceBar[], signals: readonly ScreenSignal[], period: Period, cfg: ValidationConfig): Trade[] {
  if (signals.length !== bars.length) throw new Error("One signal per bar.");
  return simulate(bars, period, cfg, (i) => signals[i]);
}

/**
 * The baseline's trades: on each bar that could enter, enter with probability
 * `rate`. Exits, fills, costs and the one-position rule are the rule's own.
 */
export function randomTrades(
  bars: readonly PriceBar[], signals: readonly ScreenSignal[], rate: number,
  draw: () => number, period: Period, cfg: ValidationConfig,
): Trade[] {
  if (signals.length !== bars.length) throw new Error("One signal per bar.");
  if (!(rate >= 0 && rate <= 1)) throw new Error("Rate must be between 0 and 1.");
  return simulate(bars, period, cfg, (i) => {
    const s = signals[i];
    if (!canEnter(s)) return { ...s, passed: false };
    const passed = draw() < rate;
    return { ...s, passed, failedRule: passed ? null : "random" };
  });
}
