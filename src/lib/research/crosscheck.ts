import { validateBars, type PriceBar } from "@/lib/indicators";
import { VALIDATION, type Trade, type ValidationConfig } from "@/lib/backtest/engine";
import { RULE_SET_VERSION } from "@/lib/screen/rules";
import { precompute, randomTrades, rng, ruleTrades, signalCounts } from "./baseline";
import { byDate, closedTrades, excessVsSpy, pooledTrades, quantile, type Pooled } from "./stats";
import { LEARN, TEST, UNIVERSE_VERSION } from "./universe";

// The trend-v1 cross-check, exactly as pre-registered in
// docs/research/trend-v1-cross-check.md. Changing anything here after the run
// is tuning: it needs a new note, not an edit.

export const CROSS_CHECK = Object.freeze({
  version: "trend-v1-cross-check",
  minBars: 252,
  repetitions: 200,
  baselineQuantile: 0.95,
});

/** All history is one period: the cutoff is past any bar. */
export const ONE_PERIOD: Readonly<ValidationConfig> = Object.freeze({ ...VALIDATION, cutoff: "9999-12-31T00:00:00.000Z" });

export interface Series { symbol: string; bars: readonly PriceBar[] }

export type VerdictLabel = "edge shown" | "no edge shown";

export interface Verdict {
  label: VerdictLabel;
  lowerBoundAboveZero: boolean;
  beatsBaseline: boolean;
  beatsSpy: boolean;
}

/** All three must hold. A missing number fails its condition. */
export function verdict(rule: { low: number | null; mean: number | null }, baselineCut: number | null, excessMean: number | null): Verdict {
  const lowerBoundAboveZero = rule.low !== null && rule.low > 0;
  const beatsBaseline = rule.mean !== null && baselineCut !== null && rule.mean > baselineCut;
  const beatsSpy = excessMean !== null && excessMean > 0;
  const shown = lowerBoundAboveZero && beatsBaseline && beatsSpy;
  return { label: shown ? "edge shown" : "no edge shown", lowerBoundAboveZero, beatsBaseline, beatsSpy };
}

export interface CrossCheckReport {
  check: string;
  ruleSet: string;
  universe: string;
  symbols: { used: string[]; skipped: { symbol: string; bars: number }[] };
  firstBar: string | null;
  lastBar: string | null;
  signalRate: number | null;
  rule: Pooled & { targets: number; stops: number; timeExits: number; pending: number };
  halves: { learn: Pooled; test: Pooled };
  years: { year: string; pooled: Pooled }[];
  baseline: { repetitions: number; cut: number | null; median: number | null; ruleBeatsShare: number | null };
  excess: { n: number; mean: number | null };
  verdict: Verdict;
}

/**
 * Runs the pre-registered check. `series` is every research symbol's
 * completed daily bars; `spy` is SPY's. Symbols with fewer than
 * CROSS_CHECK.minBars bars are reported and left out.
 */
export function runCrossCheck(series: readonly Series[], spy: readonly PriceBar[], repetitions: number = CROSS_CHECK.repetitions): CrossCheckReport {
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error("Repetitions must be a positive integer.");
  const used: (Series & { signals: ReturnType<typeof precompute> })[] = [];
  const skipped: { symbol: string; bars: number }[] = [];
  for (const s of [...series].sort((a, b) => a.symbol.localeCompare(b.symbol))) {
    if (s.bars.length < CROSS_CHECK.minBars) {
      skipped.push({ symbol: s.symbol, bars: s.bars.length });
      continue;
    }
    validateBars(s.bars);
    used.push({ ...s, signals: precompute(s.bars) });
  }

  // The rule's per-bar signal rate over every bar that could enter, pooled.
  let possible = 0, signalled = 0;
  for (const u of used) {
    const c = signalCounts(u.signals);
    possible += c.possible;
    signalled += c.signalled;
  }
  const rate = possible > 0 ? signalled / possible : null;

  const tradesBySymbol = new Map<string, Trade[]>(used.map((u) => [u.symbol, ruleTrades(u.bars, u.signals, "in-sample", ONE_PERIOD)]));
  const all = [...tradesBySymbol.values()].flat();
  const closed = closedTrades(all);
  const of = (symbols: readonly string[]) => pooledTrades(symbols.flatMap((s) => tradesBySymbol.get(s) ?? []));

  const years = [...new Set(closed.map((t) => t.entryAt!.slice(0, 4)))].sort()
    .map((year) => ({ year, pooled: pooledTrades(closed.filter((t) => t.entryAt!.startsWith(year))) }));

  const means: number[] = [];
  if (rate !== null) {
    for (let seed = 1; seed <= repetitions; seed++) {
      const draw = rng(seed);
      const trades = used.flatMap((u) => randomTrades(u.bars, u.signals, rate, draw, "in-sample", ONE_PERIOD));
      const m = pooledTrades(trades).mean;
      if (m !== null) means.push(m);
    }
  }
  const cut = quantile(means, CROSS_CHECK.baselineQuantile);
  const rule = pooledTrades(all);

  const spyDates = byDate(spy);
  const excess = closed.map((t) => excessVsSpy(t, spyDates)).filter((x): x is number => x !== null);
  const excessMean = excess.length ? excess.reduce((a, b) => a + b, 0) / excess.length : null;

  const firstBar = used.length ? used.map((u) => u.bars[0].ts.getTime()).reduce((a, b) => Math.min(a, b)) : null;
  const lastBar = used.length ? used.map((u) => u.bars.at(-1)!.ts.getTime()).reduce((a, b) => Math.max(a, b)) : null;

  return {
    check: CROSS_CHECK.version,
    ruleSet: RULE_SET_VERSION,
    universe: UNIVERSE_VERSION,
    symbols: { used: used.map((u) => u.symbol), skipped },
    firstBar: firstBar === null ? null : new Date(firstBar).toISOString().slice(0, 10),
    lastBar: lastBar === null ? null : new Date(lastBar).toISOString().slice(0, 10),
    signalRate: rate,
    rule: {
      ...rule,
      targets: closed.filter((t) => t.outcome === "target").length,
      stops: closed.filter((t) => t.outcome === "stop").length,
      timeExits: closed.filter((t) => t.outcome === "time").length,
      pending: all.length - closed.length,
    },
    halves: { learn: of(LEARN), test: of(TEST) },
    years,
    baseline: {
      repetitions: means.length,
      cut,
      median: quantile(means, 0.5),
      ruleBeatsShare: rule.mean === null || means.length === 0 ? null : means.filter((m) => rule.mean! > m).length / means.length,
    },
    excess: { n: excess.length, mean: excessMean },
    verdict: verdict(rule, cut, excessMean),
  };
}
