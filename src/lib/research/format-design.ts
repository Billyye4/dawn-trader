import { DESIGN, type DesignReport } from "./design";
import { pct } from "./format";
import { LOOKBACK } from "./trend-v2";

// The design report as plain text, for `npm run research:design`. Returns
// only: no prices, no account data.

const yes = (b: boolean) => (b ? "yes" : "no");
const share = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

export function formatDesign(r: DesignReport): string {
  const skipped = r.symbols.skipped.length
    ? `; left out (${LOOKBACK} bars or fewer): ${r.symbols.skipped.map((s) => `${s.symbol} ${s.bars}`).join(", ")}` : "";
  return [
    `${r.check} on ${r.universe}, ${r.firstBar ?? "?"} to ${r.lastBar ?? "?"}`,
    `Symbols: ${r.symbols.used.length} used${skipped}`,
    ...r.candidates.flatMap((c) => [
      "",
      `${c.id}`,
      `  ${c.rule.n} trades, mean ${pct(c.rule.mean)}, 95% ${pct(c.rule.low)} to ${pct(c.rule.high)} (${c.rule.clusters} weeks); signals on ${share(c.signalRate)} of days`,
      `  exits: ${c.exits.targets} target, ${c.exits.stops} stop, ${c.exits.timeExits} time; ${c.exits.pending} still open (excluded)`,
      `  excess over SPY: ${pct(c.excess.mean)} (${c.excess.n} trades)`,
      `  same signals on shifted dates (${c.shifted.repetitions} runs), excess over SPY: median ${pct(c.shifted.median)}, ${(DESIGN.baselineQuantile * 100).toFixed(1)}th percentile ${pct(c.shifted.cut)}; beats ${share(c.shifted.beatsShare)}; lead ${c.lead === null ? "n/a" : c.lead.toFixed(2)}`,
      `  makes money: ${yes(c.makesMoney)} | beats SPY: ${yes(c.beatsSpy)} | beats shifted dates: ${yes(c.beatsShifted)} | qualifies: ${yes(c.qualifies)}`,
    ]),
    "",
    r.chosen === null ? "Chosen: NONE. Stop here; the test group stays unused." : `Chosen: ${r.chosen}. Next: freeze it as trend-v2 and pre-register the test-group check.`,
  ].join("\n");
}
