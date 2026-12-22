import { VALIDATION } from "@/lib/backtest/engine";
import { validateBars, type PriceBar } from "@/lib/indicators";
import type { Series } from "./crosscheck";
import { choose, measure, qualify, shiftPattern, type Measured } from "./shifted";
import { byDate } from "./stats";
import { CANDIDATES, EXITS, fires, LOOKBACK, signalsFor, type BarSignals } from "./trend-v2";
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

export { choose, qualify, shiftPattern };
export type CandidateResult = Measured;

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

interface Prepared { symbol: string; bars: readonly PriceBar[]; signals: (BarSignals | null)[] }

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
  const candidates = CANDIDATES.map((c) => measure({
    id: c.id, exits: EXITS[c.idea], spyDates, repetitions, quantile: DESIGN.baselineQuantile, costBps: DESIGN.costBps, shift: "each",
    stocks: used.map((u) => ({ bars: u.bars, days: u.signals.map((x) => (x === null ? null : { atr: x.atr, fires: fires(c, x) })) })),
  }));
  const dates = used.flatMap((u) => [u.bars[0].ts.toISOString().slice(0, 10), u.bars.at(-1)!.ts.toISOString().slice(0, 10)]).sort();
  return {
    check: DESIGN.version, universe: `${UNIVERSE_V2_VERSION} learn group`, firstBar: dates[0] ?? null, lastBar: dates.at(-1) ?? null,
    symbols: { used: used.map((u) => u.symbol), skipped }, candidates, chosen: choose(candidates),
  };
}
