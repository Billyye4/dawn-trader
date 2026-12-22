import type { Trade } from "@/lib/backtest/engine";
import type { PriceBar } from "@/lib/indicators";
import { rng } from "./baseline";
import { simulateExits, type Exits } from "./simulate-exits";
import { closedTrades, excessVsSpy, pooledTrades, quantile, type Pooled } from "./stats";

// How a research design judges one rule: its own trades, the same signals moved
// to other dates, and three conditions. Shared by trend-v2 (design.ts), whose
// results it must keep reproducing exactly, and earnings-v1.

export interface Measured {
  id: string;
  signalRate: number | null;
  rule: Pooled;
  exits: { targets: number; stops: number; timeExits: number; pending: number };
  excess: { n: number; mean: number | null };
  /** Mean excess over SPY of the same signals moved to other dates. */
  shifted: { repetitions: number; median: number | null; cut: number | null; spread: number | null; beatsShare: number | null };
  /** How far the mean excess is above the shifted runs' median, in shifted-run standard deviations. */
  lead: number | null;
  makesMoney: boolean;
  beatsSpy: boolean;
  beatsShifted: boolean;
  qualifies: boolean;
}

/** One stock's days: null where no rule could signal, else its ATR(14) and whether this rule does. */
export interface StockDays { bars: readonly PriceBar[]; days: readonly ({ atr: number; fires: boolean } | null)[] }

/** The least a "together" shift moves signals, as a share of each stock's days, in either direction. */
export const SHIFT_MARGIN = 0.1;

export interface MeasureInput {
  id: string;
  exits: Exits;
  stocks: readonly StockDays[];
  spyDates: ReadonlyMap<string, PriceBar>;
  repetitions: number;
  /** Where in the shifted runs the rule must be, e.g. 0.99. */
  quantile: number;
  costBps: number;
  /**
   * "each" moves every stock's signals by its own random amount. "together"
   * moves them all by the same share of their days, so signals that fall on
   * many stocks at once (an earnings season) still do. That share stays
   * SHIFT_MARGIN away from no move at all: a small one would buy just before
   * the rise or the report that caused the signal.
   */
  shift: "each" | "together";
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** The spread (sample standard deviation) of the shifted runs' means. */
function spreadOf(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs)!;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** The three conditions. A missing number fails its condition. */
export function qualify(r: { mean: number | null; excess: number | null; cut: number | null }) {
  const makesMoney = r.mean !== null && r.mean > 0;
  const beatsSpy = r.excess !== null && r.excess > 0;
  const beatsShifted = r.excess !== null && r.cut !== null && r.excess > r.cut;
  return { makesMoney, beatsSpy, beatsShifted, qualifies: makesMoney && beatsSpy && beatsShifted };
}

/** The qualifying candidate furthest ahead of its shifted runs. An exact tie goes to the earlier one. */
export function choose(results: readonly Pick<Measured, "id" | "qualifies" | "lead">[]): string | null {
  let best: { id: string; lead: number } | null = null;
  for (const r of results) if (r.qualifies && r.lead !== null && (best === null || r.lead > best.lead)) best = { id: r.id, lead: r.lead };
  return best?.id ?? null;
}

/**
 * Which of `n` usable days signal when a stock's own pattern of signals is
 * moved `offset` days along, wrapping round. It keeps how many signals each
 * stock has and how they bunch together, and breaks only their timing. Evenly
 * spread random entries keep neither, and let useless rules through (see
 * "Why shifted dates" in the note).
 */
export function shiftPattern(pattern: readonly boolean[], offset: number): boolean[] {
  const n = pattern.length;
  return pattern.map((_, i) => pattern[(i + offset) % n]);
}

/** The rule's trades and its shifted runs, and whether it meets the three conditions. */
export function measure({ id, exits, stocks, spyDates, repetitions, quantile: cutAt, costBps, shift }: MeasureInput): Measured {
  // Per stock: the days that could signal, and whether each one does.
  const days = stocks.map((s) => s.days.flatMap((d, i) => (d === null ? [] : [{ i, fires: d.fires }])));
  const possible = days.reduce((n, d) => n + d.length, 0);
  const signalled = days.reduce((n, d) => n + d.filter((x) => x.fires).length, 0);

  const run = (patterns: readonly (readonly boolean[])[]): Trade[] => stocks.flatMap((s, k) => {
    const enter = new Set(days[k].filter((_, p) => patterns[k][p]).map((d) => d.i));
    return simulateExits(s.bars, (i) => (enter.has(i) ? s.days[i]!.atr : null), exits, costBps);
  });
  const excessOf = (trades: readonly Trade[]) => closedTrades(trades).map((t) => excessVsSpy(t, spyDates)).filter((x): x is number => x !== null);

  const own = days.map((d) => d.map((x) => x.fires));
  const all = run(own);
  const closed = closedTrades(all);
  const rule = pooledTrades(all);
  const excess = excessOf(all);
  const excessMean = mean(excess);

  const means: number[] = [];
  if (signalled > 0) {
    for (let seed = 1; seed <= repetitions; seed++) {
      const draw = rng(seed), shared = shift === "together" ? SHIFT_MARGIN + draw() * (1 - 2 * SHIFT_MARGIN) : null;
      const m = mean(excessOf(run(own.map((pattern) => shiftPattern(pattern, Math.floor((shared ?? draw()) * pattern.length))))));
      if (m !== null) means.push(m);
    }
  }
  const cut = quantile(means, cutAt), median = quantile(means, 0.5), spread = spreadOf(means);
  return {
    id, signalRate: possible > 0 ? signalled / possible : null, rule,
    exits: {
      targets: closed.filter((t) => t.outcome === "target").length, stops: closed.filter((t) => t.outcome === "stop").length,
      timeExits: closed.filter((t) => t.outcome === "time").length, pending: all.length - closed.length,
    },
    excess: { n: excess.length, mean: excessMean },
    shifted: {
      repetitions: means.length, median, cut, spread,
      beatsShare: excessMean === null || means.length === 0 ? null : means.filter((m) => excessMean > m).length / means.length,
    },
    lead: excessMean === null || median === null || spread === null || spread === 0 ? null : (excessMean - median) / spread,
    ...qualify({ mean: rule.mean, excess: excessMean, cut }),
  };
}
