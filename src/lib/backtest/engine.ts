import { validateBars, type PriceBar } from "@/lib/indicators";
import { levels, screen, type ScreenSignal } from "@/lib/screen/rules";

export interface ValidationConfig {
  version: string; cutoff: string; costBps: number; minSamples: number;
  minWilsonLow: number; maxHoldingBars: number;
}
export const VALIDATION: Readonly<ValidationConfig> = Object.freeze({
  version: "validation-v1", cutoff: "2026-01-01T00:00:00.000Z",
  costBps: 20, minSamples: 20, minWilsonLow: 0.5, maxHoldingBars: 20,
});
export type Period = "in-sample" | "holdout";
export interface Trade {
  signalAt: string; entryAt: string | null; exitAt: string | null;
  entry: number | null; exit: number | null; stop: number | null; target: number | null;
  outcome: "target" | "stop" | "time" | "pending"; netReturnPct: number | null;
}
export interface Backtest {
  period: Period; samples: number; hits: number; pending: number;
  hitRate: number | null; hitRateLow: number | null; hitRateHigh: number | null;
  avgNetReturnPct: number | null; passed: boolean; failedRule: string | null; trades: Trade[];
}

/** Two-sided 95% Wilson score interval; no samples means no estimate. */
export function wilson(hits: number, samples: number): { low: number; high: number } | null {
  if (!Number.isInteger(samples) || !Number.isInteger(hits) || samples < 0 || hits < 0 || hits > samples) {
    throw new Error("Invalid hit counts.");
  }
  if (!samples) return null;
  const z = 1.959963984540054, p = hits / samples, d = 1 + z * z / samples;
  const center = (p + z * z / (2 * samples)) / d;
  const margin = z * Math.sqrt(p * (1 - p) / samples + z * z / (4 * samples * samples)) / d;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

function checkConfig(cfg: ValidationConfig) {
  if (!Number.isFinite(Date.parse(cfg.cutoff)) || !Number.isFinite(cfg.costBps) || cfg.costBps < 0 ||
      !Number.isInteger(cfg.minSamples) || cfg.minSamples < 1 ||
      !Number.isFinite(cfg.minWilsonLow) || cfg.minWilsonLow < 0 || cfg.minWilsonLow > 1 ||
      !Number.isInteger(cfg.maxHoldingBars) || cfg.maxHoldingBars < 1) throw new Error("Invalid validation config.");
}

/**
 * The trades for `available` (oldest first), asking `signalAt(i)` for the
 * signal on bar i, which must see only bars 0..i. backtest() passes prefixes;
 * research code passes precomputed signals, so repeated runs over the same
 * bars don't recompute every indicator.
 */
export function simulate(
  available: readonly PriceBar[], period: Period, cfg: ValidationConfig,
  signalAt: (i: number) => ScreenSignal,
): Trade[] {
  const cutoff = new Date(cfg.cutoff);
  const trades: Trade[] = [];
  for (let i = 0; i < available.length; i++) {
    if (period === "holdout" && available[i].ts < cutoff) continue;
    const pick = signalAt(i);
    if (!pick.passed || pick.indicators.atr14 === null) continue;
    const next = available[i + 1];
    const t: Trade = { signalAt: available[i].ts.toISOString(), entryAt: next?.ts.toISOString() ?? null,
      exitAt: null, entry: next?.open ?? null, exit: null, stop: null, target: null,
      outcome: "pending", netReturnPct: null };
    if (!next) { trades.push(t); break; }
    const risk = levels(next.open, pick.indicators.atr14);
    if (risk.stop <= 0) continue;
    t.stop = risk.stop; t.target = risk.target;
    let end = i + 1;
    for (let j = i + 1; j < available.length && j <= i + cfg.maxHoldingBars; j++) {
      end = j;
      const b = available[j];
      let exit: number | null = null;
      if (b.open <= risk.stop) { exit = b.open; t.outcome = "stop"; }
      else if (b.open >= risk.target) { exit = risk.target; t.outcome = "target"; }
      else if (b.low <= risk.stop) { exit = risk.stop; t.outcome = "stop"; }
      else if (b.high >= risk.target) { exit = risk.target; t.outcome = "target"; }
      else if (j === i + cfg.maxHoldingBars) { exit = b.close; t.outcome = "time"; }
      if (exit !== null) {
        t.exit = exit; t.exitAt = b.ts.toISOString();
        t.netReturnPct = ((exit - next.open) / next.open - cfg.costBps / 10_000) * 100;
        break;
      }
    }
    trades.push(t);
    i = end; // no new signal on the exit bar; re-enter earliest the following signal day
  }
  return trades;
}

/**
 * Signal logic only gets prefixes. Each period has its own observation boundary:
 * training outcomes never read across the cutoff. One position at a time per period.
 */
export function backtest(
  bars: readonly PriceBar[], period: Period, cfg: ValidationConfig = VALIDATION,
  signal: (prefix: readonly PriceBar[]) => ScreenSignal = screen,
): Backtest {
  validateBars(bars);
  checkConfig(cfg);
  const available = period === "in-sample" ? bars.filter(b => b.ts < new Date(cfg.cutoff)) : bars;
  const trades = simulate(available, period, cfg, (i) => signal(available.slice(0, i + 1)));
  const closed = trades.filter(t => t.outcome !== "pending");
  const samples = closed.length, hits = closed.filter(t => t.outcome === "target").length;
  const interval = wilson(hits, samples);
  const mean = samples ? closed.reduce((n, t) => n + t.netReturnPct!, 0) / samples : null;
  const failedRule = samples < cfg.minSamples ? "min-samples" :
    interval!.low < cfg.minWilsonLow ? "wilson-lower-bound" : mean! <= 0 ? "nonpositive-net-return" : null;
  return { period, samples, hits, pending: trades.length - samples, hitRate: samples ? hits / samples : null,
    hitRateLow: interval?.low ?? null, hitRateHigh: interval?.high ?? null,
    avgNetReturnPct: mean, passed: failedRule === null, failedRule, trades };
}
