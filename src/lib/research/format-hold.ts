import { pct } from "./format";
import { HOLD_V1, type HoldReport, type Version } from "./hold-v1";

// The hold test's report as plain text, for `npm run research:hold`. Returns
// only: no prices, no account data.

const NAMES: Readonly<Record<Version, string>> = { "sell-at-20": "Sell at 20 days", hold: "Hold", swap: "Swap from day 20" };
const yes = (b: boolean) => (b ? "yes" : "no");
const num = (x: number | null) => (x === null ? "n/a" : x.toFixed(1));

export function formatHold(r: HoldReport): string {
  const short = r.symbols.short.length ? `; too short to signal: ${r.symbols.short.map((s) => `${s.symbol} ${s.bars}`).join(", ")}` : "";
  return [
    `${r.check} on ${r.universe}, ${r.firstDay ?? "?"} to ${r.lastDay ?? "?"} (${r.days} trading days)`,
    `Stocks: ${r.symbols.used.length} used${short}. ${r.lists} random lists of ${HOLD_V1.listSize}`,
    ...r.versions.flatMap((v) => [
      "",
      NAMES[v.id],
      `  a year: ${pct(v.yearly.mean)} on average; 9 in 10 lists between ${pct(v.yearly.low)} and ${pct(v.yearly.high)}; worst drop ${pct(v.worstDrop)}`,
      `  ${num(v.tradesPerYear)} trades a year, ${num(v.swapsPerYear)} of them ended by a swap; held ${num(v.daysHeld)} days; cost ${v.costPerYear === null ? "n/a" : `${v.costPerYear.toFixed(2)}%`} a year`,
      `  ended by: ${v.exits.target} target, ${v.exits.stop} stop, ${v.exits.time} 20-day sale, ${v.exits.swap} swap; ${v.exits.held} still held`,
      `  by year: ${v.years.map((y) => `${y.year} ${pct(y.mean)}`).join(", ")}`,
    ]),
    "",
    "SPY, for reading only",
    `  a year: ${pct(r.spy.yearly)}; worst drop ${pct(r.spy.worstDrop)}`,
    `  by year: ${r.spy.years.map((y) => `${y.year} ${pct(y.mean)}`).join(", ")}`,
    ...r.comparisons.flatMap((c) => [
      "",
      `${NAMES[c.id]}, against selling at 20 days`,
      `  difference a year: ${pct(c.difference)}, range ${pct(c.low)} to ${pct(c.high)} (${c.blocks} blocks of ${HOLD_V1.blockDays} days)`,
      `  earned more: ${yes(c.earnedMore)} | range above zero: ${yes(c.aboveZero)} | passes: ${yes(c.passes)}`,
    ]),
    "",
    r.chosen === null ? "Result: NEITHER passes. By the plan, the 20-day sale comes back." : `Result: ${NAMES[r.chosen]} passes.`,
  ].join("\n");
}
