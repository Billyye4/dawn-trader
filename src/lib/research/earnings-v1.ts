import { VALIDATION } from "@/lib/backtest/engine";
import { earningsOutcome, type EarningsOutcome } from "@/lib/earnings";
import { validateBars, type PriceBar } from "@/lib/indicators";
import { screen } from "@/lib/screen/rules";
import type { Series } from "./crosscheck";
import { choose, measure, type Measured } from "./shifted";
import type { Exits } from "./simulate-exits";
import { byDate } from "./stats";
import { LEARN_V2, UNIVERSE_V2_VERSION } from "./universe";

// The earnings-v1 design run, exactly as pre-registered in
// docs/research/earnings-v1-design.md: does buying after a company beats
// expectations show better timing than chance? Research only: nothing live
// reads this. Changing a number here after the run is tuning and needs a new
// note. It refuses any symbol outside the learn group.

export const EARNINGS_V1 = Object.freeze({
  version: "earnings-v1-design",
  /** The first and last day of reports and prices used. Later ones never are, so a rerun gives the same result. */
  from: "2021-12-20",
  through: "2026-12-18",
  /** Sessions after a report's first session in which `trend-beat` still counts it. */
  recentSessions: 60,
  repetitions: 1000,
  /** 5% shared between the three rules. */
  baselineQuantile: 1 - 0.05 / 3,
  /** A rule with fewer closed trades gets no verdict. */
  minTrades: 200,
  costBps: VALIDATION.costBps,
});

/** Bars a stock needs before it can signal, so every report `trend-beat` could need falls inside its prices. */
export const EARNINGS_LOOKBACK = EARNINGS_V1.recentSessions + 1;

export type RuleId = "beat" | "beat-rise" | "trend-beat";

/** 200%: DEFAULT_LIMITS' sameDayStopPct, the live day-of-purchase rule. */
const slow: Readonly<Exits> = Object.freeze({ stopAtr: 3, targetAtr: 6, maxBars: 60, sameDayStopPct: 200 });

/** In a fixed order, which also settles an exact tie. */
export const EARNINGS_RULES: readonly { id: RuleId; exits: Readonly<Exits> }[] = Object.freeze([
  Object.freeze({ id: "beat" as const, exits: slow }),
  Object.freeze({ id: "beat-rise" as const, exits: slow }),
  Object.freeze({ id: "trend-beat" as const, exits: Object.freeze({ stopAtr: 2, targetAtr: 3, maxBars: 20, sameDayStopPct: 200 }) }),
]);

export interface Report {
  reportDate: string;
  /** "am" before the open, "pm" after the close, null when not stated. */
  timing: string | null;
  epsEstimate: number | null;
  epsActual: number | null;
}

const dateKey = (b: PriceBar) => b.ts.toISOString().slice(0, 10);

/**
 * The first session that could react to a report: the report's own day when it
 * came before the open, otherwise the next session, also when the time isn't
 * stated. Null when the stored prices don't show it: the first bar can't be
 * told from a later reaction, and a report after the last bar has none yet.
 */
export function reactionIndex(dates: readonly string[], report: Pick<Report, "reportDate" | "timing">): number | null {
  const i = dates.findIndex((d) => (report.timing === "am" ? d >= report.reportDate : d > report.reportDate));
  return i > 0 ? i : null;
}

/** The result known at the close of each bar where one first counts. Two on one bar: the later report. */
function outcomesByBar(dates: readonly string[], reports: readonly Report[]): Map<number, EarningsOutcome> {
  const out = new Map<number, EarningsOutcome>();
  for (const r of [...reports].sort((a, b) => (a.reportDate < b.reportDate ? -1 : 1))) {
    const i = reactionIndex(dates, r);
    if (i !== null) out.set(i, earningsOutcome(r.epsEstimate, r.epsActual));
  }
  return out;
}

export interface DaySignals { atr: number; rules: Readonly<Record<RuleId, boolean>> }

/**
 * Every rule's signal on each bar, using that bar, earlier ones and reports
 * already out. Null where a rule couldn't be worked out, so all three and
 * their shifted runs choose from the same days.
 */
export function earningsSignals(bars: readonly PriceBar[], spy: ReadonlyMap<string, PriceBar>, reports: readonly Report[]): (DaySignals | null)[] {
  const dates = bars.map(dateKey);
  const outcomes = outcomesByBar(dates, reports);
  let last: { at: number; outcome: EarningsOutcome } | null = null;
  return bars.map((bar, i) => {
    const today = outcomes.get(i);
    if (today) last = { at: i, outcome: today };
    if (i < EARNINGS_LOOKBACK) return null;
    const s = screen(bars.slice(0, i + 1));
    const atr = s.indicators.atr14;
    const spyNow = spy.get(dates[i]), spyBefore = spy.get(dates[i - 1]);
    if (atr === null || atr <= 0 || !spyNow || !spyBefore) return null;
    const beat = today === "beat";
    return {
      atr,
      rules: {
        "beat": beat,
        "beat-rise": beat && bar.close / bars[i - 1].close > spyNow.close / spyBefore.close,
        "trend-beat": s.passed && last !== null && last.outcome === "beat" && i - last.at <= EARNINGS_V1.recentSessions,
      },
    };
  });
}

export interface EarningsRuleResult extends Measured {
  /** At least EARNINGS_V1.minTrades closed trades. Without them there's no verdict, and it can't qualify. */
  enough: boolean;
}

export interface EarningsDesignReport {
  check: string;
  universe: string;
  firstBar: string | null;
  lastBar: string | null;
  symbols: { used: string[]; skipped: { symbol: string; bars: number }[]; noReports: string[] };
  /** Reports whose first session is in the prices used, by result. */
  reports: Record<EarningsOutcome, number> & { noTime: number };
  rules: EarningsRuleResult[];
  /** The rule to freeze and check once on the test group, or null: stop here. */
  chosen: string | null;
}

/** Applies the trade minimum to a measured rule. */
export function withMinimum(m: Measured): EarningsRuleResult {
  const enough = m.rule.n >= EARNINGS_V1.minTrades;
  return { ...m, enough, qualifies: enough && m.qualifies };
}

/**
 * Runs the design. `series` and `reports` must be learn-group symbols only. A
 * stock with too few bars, or no report at all, is listed and left out; one
 * with no stored prices is an error, because a run on part of the group would
 * be an early look.
 */
export function runEarningsDesign(
  series: readonly Series[], spy: readonly PriceBar[], reports: ReadonlyMap<string, readonly Report[]>,
  repetitions: number = EARNINGS_V1.repetitions, shift: "each" | "together" = "together",
): EarningsDesignReport {
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error("Repetitions must be a positive integer.");
  const outside = [...new Set([...series.map((s) => s.symbol), ...reports.keys()])].filter((s) => !LEARN_V2.includes(s));
  if (outside.length) throw new Error(`Not in the learn group: ${outside.join(", ")}. The design run may only see the learn group.`);
  if (new Set(series.map((s) => s.symbol)).size !== series.length) throw new Error("A symbol appears twice.");

  const inside = (bars: readonly PriceBar[]) => bars.filter((b) => dateKey(b) >= EARNINGS_V1.from && dateKey(b) <= EARNINGS_V1.through);
  const benchmark = inside(spy);
  validateBars(benchmark);
  const missing = series.filter((s) => inside(s.bars).length === 0).map((s) => s.symbol);
  if (missing.length) throw new Error(`No stored prices for: ${missing.join(", ")}. Run npm run research:fetch first.`);

  const spyDates = byDate(benchmark);
  const used: { symbol: string; bars: readonly PriceBar[]; signals: (DaySignals | null)[] }[] = [];
  const symbols: EarningsDesignReport["symbols"] = { used: [], skipped: [], noReports: [] };
  const counts = { beat: 0, missed: 0, met: 0, unknown: 0, noTime: 0 };
  for (const s of [...series].sort((a, b) => (a.symbol < b.symbol ? -1 : 1))) {
    const bars = inside(s.bars);
    if (bars.length <= EARNINGS_LOOKBACK) { symbols.skipped.push({ symbol: s.symbol, bars: bars.length }); continue; }
    const own = (reports.get(s.symbol) ?? []).filter((r) => r.reportDate >= EARNINGS_V1.from && r.reportDate <= EARNINGS_V1.through);
    if (own.length === 0) { symbols.noReports.push(s.symbol); continue; }
    validateBars(bars);
    const dates = bars.map(dateKey);
    for (const r of own) {
      if (reactionIndex(dates, r) === null) continue;
      counts[earningsOutcome(r.epsEstimate, r.epsActual)]++;
      if (r.timing !== "am" && r.timing !== "pm") counts.noTime++;
    }
    symbols.used.push(s.symbol);
    used.push({ symbol: s.symbol, bars, signals: earningsSignals(bars, spyDates, own) });
  }

  const rules = EARNINGS_RULES.map(({ id, exits }) => withMinimum(measure({
    id, exits, spyDates, repetitions, quantile: EARNINGS_V1.baselineQuantile, costBps: EARNINGS_V1.costBps, shift,
    stocks: used.map((u) => ({ bars: u.bars, days: u.signals.map((x) => (x === null ? null : { atr: x.atr, fires: x.rules[id] })) })),
  })));
  const ends = used.flatMap((u) => [dateKey(u.bars[0]), dateKey(u.bars.at(-1)!)]).sort();
  return {
    check: EARNINGS_V1.version, universe: `${UNIVERSE_V2_VERSION} learn group`, firstBar: ends[0] ?? null, lastBar: ends.at(-1) ?? null,
    symbols, reports: counts, rules, chosen: choose(rules),
  };
}
