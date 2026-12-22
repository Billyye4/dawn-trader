import { VALIDATION, type Trade } from "@/lib/backtest/engine";
import { validateBars, type PriceBar } from "@/lib/indicators";
import { rng } from "./baseline";
import type { Series } from "./crosscheck";
import { simulateExits } from "./simulate-exits";
import { byDate, closedTrades, excessVsSpy, pooledTrades, quantile, type Pooled } from "./stats";
import { CANDIDATES, EXITS, fires, LOOKBACK, signalsFor, type BarSignals, type Candidate } from "./trend-v2";
import { LEARN_V2, UNIVERSE_V2_VERSION } from "./universe";

// The trend-v2 design run, exactly as pre-registered in
// docs/research/trend-v2-design.md: measures the six candidates on the learn
// group and picks at most one. It refuses any other symbol, so the test group
// can't be looked at by accident.

export const DESIGN = Object.freeze({
  version: "trend-v2-design",
  /** Later bars are never used, so a rerun gives the same result. */
  through: "2026-12-18",
  repetitions: 1000,
  /** 5% shared between the six candidates. */
  baselineQuantile: 1 - 0.05 / CANDIDATES.length,
  costBps: VALIDATION.costBps,
});

export interface CandidateResult {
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

export interface DesignReport {
  check: string;
  universe: string;
  firstBar: string | null;
  lastBar: string | null;
  symbols: { used: string[]; skipped: { symbol: string; bars: number }[] };
  candidates: CandidateResult[];
  /** The candidate to freeze as trend-v2, or null: stop here. */
  chosen: string | null;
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
export function choose(results: readonly Pick<CandidateResult, "id" | "qualifies" | "lead">[]): string | null {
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

interface Prepared { symbol: string; bars: readonly PriceBar[]; signals: (BarSignals | null)[] }

function measure(c: Candidate, used: readonly Prepared[], spyDates: ReadonlyMap<string, PriceBar>, repetitions: number): CandidateResult {
  const exits = EXITS[c.idea];
  // Per stock: the days that could signal, and whether each one does.
  const days = used.map((u) => u.signals.flatMap((s, i) => (s === null ? [] : [{ i, fires: fires(c, s) }])));
  const possible = days.reduce((n, d) => n + d.length, 0);
  const signalled = days.reduce((n, d) => n + d.filter((x) => x.fires).length, 0);

  const run = (patterns: readonly (readonly boolean[])[]): Trade[] => used.flatMap((u, k) => {
    const enter = new Set(days[k].filter((_, p) => patterns[k][p]).map((d) => d.i));
    return simulateExits(u.bars, (i) => (enter.has(i) ? u.signals[i]!.atr : null), exits, DESIGN.costBps);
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
      const draw = rng(seed);
      const m = mean(excessOf(run(own.map((pattern) => shiftPattern(pattern, Math.floor(draw() * pattern.length))))));
      if (m !== null) means.push(m);
    }
  }
  const cut = quantile(means, DESIGN.baselineQuantile), median = quantile(means, 0.5), spread = spreadOf(means);
  return {
    id: c.id, signalRate: possible > 0 ? signalled / possible : null, rule,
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

/**
 * Runs the design. `series` must be learn-group symbols only. Symbols without
 * enough bars to signal are reported and left out; one with no bars at all is
 * an error, because a run on part of the group would be an early look.
 */
export function runDesign(series: readonly Series[], spy: readonly PriceBar[], repetitions: number = DESIGN.repetitions): DesignReport {
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error("Repetitions must be a positive integer.");
  const outside = series.filter((s) => !LEARN_V2.includes(s.symbol)).map((s) => s.symbol);
  if (outside.length) throw new Error(`Not in the learn group: ${outside.join(", ")}. The design run may only see the learn group.`);
  if (new Set(series.map((s) => s.symbol)).size !== series.length) throw new Error("A symbol appears twice.");

  const upTo = (bars: readonly PriceBar[]) => bars.filter((b) => b.ts.toISOString().slice(0, 10) <= DESIGN.through);
  const benchmark = upTo(spy);
  validateBars(benchmark);
  const missing = series.filter((s) => upTo(s.bars).length === 0).map((s) => s.symbol);
  if (missing.length) throw new Error(`No stored prices for: ${missing.join(", ")}. Run npm run research:fetch first.`);

  const used: Prepared[] = [];
  const skipped: { symbol: string; bars: number }[] = [];
  for (const s of [...series].sort((a, b) => (a.symbol < b.symbol ? -1 : 1))) {
    const bars = upTo(s.bars);
    if (bars.length <= LOOKBACK) { skipped.push({ symbol: s.symbol, bars: bars.length }); continue; }
    validateBars(bars);
    used.push({ symbol: s.symbol, bars, signals: signalsFor(bars, benchmark) });
  }

  const spyDates = byDate(benchmark);
  const candidates = CANDIDATES.map((c) => measure(c, used, spyDates, repetitions));
  const dates = used.flatMap((u) => [u.bars[0].ts.toISOString().slice(0, 10), u.bars.at(-1)!.ts.toISOString().slice(0, 10)]).sort();
  return {
    check: DESIGN.version, universe: `${UNIVERSE_V2_VERSION} learn group`, firstBar: dates[0] ?? null, lastBar: dates.at(-1) ?? null,
    symbols: { used: used.map((u) => u.symbol), skipped }, candidates, chosen: choose(candidates),
  };
}
