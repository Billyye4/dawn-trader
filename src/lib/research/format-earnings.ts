import { EARNINGS_LOOKBACK, EARNINGS_V1, type EarningsDesignReport } from "./earnings-v1";
import { pct } from "./format";

// The earnings-v1 report as plain text, for `npm run research:earnings`.
// Averages and counts only: no prices, no single company's result.

const yes = (b: boolean) => (b ? "yes" : "no");
const share = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

export function formatEarningsDesign(r: EarningsDesignReport, rejected = 0): string {
  const { beat, missed, met, unknown, noTime } = r.reports;
  return [
    `${r.check} on ${r.universe}, ${r.firstBar ?? "?"} to ${r.lastBar ?? "?"}`,
    `Symbols: ${r.symbols.used.length} used`
      + (r.symbols.skipped.length ? `; left out (${EARNINGS_LOOKBACK} bars or fewer): ${r.symbols.skipped.map((s) => `${s.symbol} ${s.bars}`).join(", ")}` : "")
      + (r.symbols.noReports.length ? `; left out (no reports): ${r.symbols.noReports.join(", ")}` : ""),
    `Reports: ${beat + missed + met + unknown} (${beat} beat, ${missed} missed, ${met} as expected, ${unknown} without both figures); ${noTime} without a time of day; ${rejected} bad rows left out`,
    ...r.rules.flatMap((c) => [
      "",
      `${c.id}`,
      `  ${c.rule.n} trades, mean ${pct(c.rule.mean)}, 95% ${pct(c.rule.low)} to ${pct(c.rule.high)} (${c.rule.clusters} weeks); signals on ${share(c.signalRate)} of days`,
      `  exits: ${c.exits.targets} target, ${c.exits.stops} stop, ${c.exits.timeExits} time; ${c.exits.pending} still open (excluded)`,
      `  excess over SPY: ${pct(c.excess.mean)} (${c.excess.n} trades)`,
      `  same signals on shifted dates (${c.shifted.repetitions} runs), excess over SPY: median ${pct(c.shifted.median)}, ${(EARNINGS_V1.baselineQuantile * 100).toFixed(2)}rd percentile ${pct(c.shifted.cut)}; beats ${share(c.shifted.beatsShare)}; lead ${c.lead === null ? "n/a" : c.lead.toFixed(2)}`,
      `  makes money: ${yes(c.makesMoney)} | beats SPY: ${yes(c.beatsSpy)} | beats shifted dates: ${yes(c.beatsShifted)} | `
        + (c.enough ? `qualifies: ${yes(c.qualifies)}` : `NO VERDICT: fewer than ${EARNINGS_V1.minTrades} closed trades`),
    ]),
    "",
    r.chosen === null ? "Chosen: NONE. Stop here; the test group stays unused." : `Chosen: ${r.chosen}. Next: freeze it and pre-register one check on the test group.`,
  ].join("\n");
}
