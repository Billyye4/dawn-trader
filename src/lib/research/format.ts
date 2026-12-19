import { CROSS_CHECK, type CrossCheckReport } from "./crosscheck";
import type { Pooled } from "./stats";

// The cross-check report as plain text, for `npm run research`. Returns only:
// no prices, no account data.

export const pct = (x: number | null, digits = 2) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(digits)}%`);

const line = (label: string, p: Pooled) =>
  `${label.padEnd(12)} ${String(p.n).padStart(5)} trades  mean ${pct(p.mean).padStart(7)}  95% ${pct(p.low)} to ${pct(p.high)}  (${p.clusters} weeks)`;

export function formatReport(r: CrossCheckReport): string {
  const skipped = r.symbols.skipped.length
    ? `, skipped (under ${CROSS_CHECK.minBars} bars): ${r.symbols.skipped.map((s) => `${s.symbol} ${s.bars}`).join(", ")}`
    : "";
  const beats = r.baseline.ruleBeatsShare === null ? "n/a" : `${Math.round(r.baseline.ruleBeatsShare * 100)}%`;
  return [
    `${r.check}: ${r.ruleSet} on ${r.universe}, ${r.firstBar ?? "?"} to ${r.lastBar ?? "?"}`,
    `Symbols: ${r.symbols.used.length} used${skipped}`,
    `Signal rate: ${r.signalRate === null ? "n/a" : `${(r.signalRate * 100).toFixed(1)}% of bars that could enter`}`,
    "",
    line("All", r.rule),
    `             exits: ${r.rule.targets} target, ${r.rule.stops} stop, ${r.rule.timeExits} time; ${r.rule.pending} still open (excluded)`,
    line("Learn half", r.halves.learn),
    line("Test half", r.halves.test),
    ...r.years.map((y) => line(y.year, y.pooled)),
    "",
    `Random entries (${r.baseline.repetitions} runs): median ${pct(r.baseline.median)}, 95th percentile ${pct(r.baseline.cut)}; the rule beats ${beats} of them`,
    `Excess over SPY: ${pct(r.excess.mean)} per trade (${r.excess.n} trades)`,
    "",
    `1. 95% lower bound above 0:     ${r.verdict.lowerBoundAboveZero ? "yes" : "no"}`,
    `2. Beats random entries (p95):  ${r.verdict.beatsBaseline ? "yes" : "no"}`,
    `3. Beats SPY on average:        ${r.verdict.beatsSpy ? "yes" : "no"}`,
    `Verdict: ${r.verdict.label.toUpperCase()}`,
  ].join("\n");
}
