import { EXIT_V1, type BuySide, type ExitId, type ExitReport, type TradeGroup } from "./exit-v1";
import { pct } from "./format";

// The exit test's report as plain text, for `npm run research:exits`. Returns
// only: no prices, no account data.

const NAMES: Readonly<Record<ExitId, string>> = {
  dawn: "Dawn's stop and target, sold by day 20",
  yours: "Your 5% trailing stop once up 10%, no loss limit",
  "yours+limit": "The same, with a 10% loss limit",
  "trail-10": "A 10% trailing stop from the start",
  "hold-63": "No exit until day 63 (shown only)",
};
const yes = (b: boolean) => (b ? "yes" : "no");
const num = (x: number | null, digits = 1) => (x === null ? "n/a" : x.toFixed(digits));
const share = (x: number | null) => (x === null ? "n/a" : `${x.toFixed(1)}%`);
const points = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}`);
const group = (name: string, g: TradeGroup) => `${name} ${pct(g.result)} (${g.trades} trades)`;

function side(b: BuySide, decides: boolean): string[] {
  return [
    ...b.exits.flatMap((e) => [
      "",
      NAMES[e.id],
      `  a year: ${pct(e.yearly.mean)} on average; 9 in 10 lists between ${pct(e.yearly.low)} and ${pct(e.yearly.high)}; worst drop ${pct(e.worstDrop)}`,
      `  before cost ${pct(e.beforeCost)}; strict reading ${pct(e.strict)}`,
      `  ${num(e.tradesPerYear)} trades a year, held ${num(e.daysHeld)} days; ${share(e.invested)} of the account in stocks`,
      `  worst trade ${pct(e.trades.worst)}; lost over ${EXIT_V1.largeLoss * 100}%: ${share(e.trades.largeLosses)} of ${e.trades.sold} trades`,
      `  ended by: ${e.trades.ended.target} target, ${e.trades.ended.stop} stop, ${e.trades.ended.trail} trailing stop, ${e.trades.ended.time} last day; ${e.trades.ended.held} still held`,
      `  per trade: ${group("all", e.trades.all)}, ${group("calmer stocks", e.trades.calm)}, ${group("jumpier stocks", e.trades.jumpy)}`,
      ...(e.trades.all.recovered === null ? [] : [`  sold by the trailing stop, then above the earlier high within ${EXIT_V1.recoverDays} days: ${share(e.trades.all.recovered)} (calmer ${share(e.trades.calm.recovered)}, jumpier ${share(e.trades.jumpy.recovered)})`]),
      `  by year: ${e.years.map((y) => `${y.year} ${pct(y.mean)}`).join(", ")}`,
    ]),
    "",
    "Against Dawn's exits, in points a year",
    ...b.comparisons.flatMap((c) => [
      `  ${NAMES[c.id]}`,
      `    main ${points(c.main.difference)}, range ${points(c.main.low)} to ${points(c.main.high)} (${c.main.blocks} blocks of ${EXIT_V1.blockDays} days)${decides ? ` | above +${EXIT_V1.headStart}: ${yes(c.passes)}` : ""}`,
      `    strict ${points(c.strict.difference)}, range ${points(c.strict.low)} to ${points(c.strict.high)}`,
    ]),
    `  What your loss limit adds, for reading only: ${points(b.limitAdds.difference)}, range ${points(b.limitAdds.low)} to ${points(b.limitAdds.high)}`,
  ];
}

export function formatExits(r: ExitReport): string {
  const short = r.symbols.short.length ? `; too short to signal: ${r.symbols.short.map((s) => `${s.symbol} ${s.bars}`).join(", ")}` : "";
  const chosen = r.strongest.comparisons.find((c) => c.id === r.chosen);
  return [
    `${r.check} on ${r.universe}`,
    `Stocks: ${r.symbols.used.length} used${short}. ${r.lists} random lists of ${EXIT_V1.listSize}`,
    "",
    `== Buying the strongest, as Dawn does (this decides): ${r.strongest.firstDay} to ${r.lastDay}, ${r.strongest.days} trading days`,
    ...side(r.strongest, true),
    "",
    "SPY, for reading only",
    `  a year: ${pct(r.spy.yearly)}; worst drop ${pct(r.spy.worstDrop)}`,
    `  by year: ${r.spy.years.map((y) => `${y.year} ${pct(y.mean)}`).join(", ")}`,
    "",
    ...(r.dips === null ? ["== Buying drops in rising stocks: not enough days"] : [
      `== Buying drops in rising stocks (for reading only): ${r.dips.firstDay} to ${r.lastDay}, ${r.dips.days} trading days`,
      ...side(r.dips, false),
    ]),
    "",
    chosen === undefined ? "Result: NONE passes. By the plan, Dawn keeps its stop and target, and the 20-day sale comes back."
      : `Result: ${NAMES[chosen.id]} passes.${chosen.strictAgrees ? "" : " WARNING: it isn't clearly ahead in the strict reading, so this depends on the order of prices within a day."}`,
  ].join("\n");
}
