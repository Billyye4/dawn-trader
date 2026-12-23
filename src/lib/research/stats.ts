import type { PriceBar } from "@/lib/indicators";
import type { Trade } from "@/lib/backtest/engine";

// Pooled statistics for research checks. Pure functions; no database.

/** Two-sided 95% normal quantile. */
export const Z95 = 1.959963984540054;

const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06];
/** Student's t for a 95% range with `df` degrees of freedom. Past 25 it stays at 25's value, which is slightly wide. */
export function t95(df: number): number {
  if (!Number.isInteger(df) || df < 1) throw new Error("Degrees of freedom must be a positive integer.");
  return T95[Math.min(df, T95.length) - 1];
}

export interface Pooled {
  n: number;
  clusters: number;
  mean: number | null;
  /** Standard error clustered by `cluster`, with the G/(G-1) correction. Null below 2 clusters. */
  se: number | null;
  low: number | null;
  high: number | null;
}

/**
 * The mean of `values` and a 95% interval whose standard error allows for
 * values in the same cluster moving together (CR1: the sum of squared
 * cluster residual totals over n², times G/(G-1)).
 */
export function pooledMean(values: readonly { value: number; cluster: string }[], z = Z95): Pooled {
  const n = values.length;
  for (const v of values) if (!Number.isFinite(v.value)) throw new Error("Non-finite value.");
  const groups = new Map<string, number[]>();
  for (const v of values) (groups.get(v.cluster) ?? groups.set(v.cluster, []).get(v.cluster)!).push(v.value);
  const g = groups.size;
  if (n === 0) return { n, clusters: 0, mean: null, se: null, low: null, high: null };
  const mean = values.reduce((s, v) => s + v.value, 0) / n;
  if (g < 2) return { n, clusters: g, mean, se: null, low: null, high: null };
  let sum = 0;
  for (const members of groups.values()) {
    const residual = members.reduce((s, x) => s + (x - mean), 0);
    sum += residual * residual;
  }
  const se = Math.sqrt((g / (g - 1)) * sum) / n;
  return { n, clusters: g, mean, se, low: mean - z * se, high: mean + z * se };
}

/** The ISO 8601 week of a date, like "2026-W51". Uses the UTC calendar date. */
export function isoWeek(at: Date | string): string {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) throw new Error("Invalid date.");
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const weekday = day.getUTCDay() || 7; // Monday 1 ... Sunday 7
  day.setUTCDate(day.getUTCDate() + 4 - weekday); // the Thursday of this week decides the year
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Closed trades only: every other outcome has no return yet. */
export function closedTrades(trades: readonly Trade[]): Trade[] {
  return trades.filter((t) => t.outcome !== "pending" && t.netReturnPct !== null && t.entryAt !== null && t.exitAt !== null);
}

/** Closed trades pooled, clustered by the ISO week they were entered. */
export function pooledTrades(trades: readonly Trade[]): Pooled {
  return pooledMean(closedTrades(trades).map((t) => ({ value: t.netReturnPct!, cluster: isoWeek(t.entryAt!) })));
}

const dateKey = (at: Date | string) => new Date(at).toISOString().slice(0, 10);

/** SPY's bars keyed by UTC calendar date, for excessVsSpy. */
export function byDate(bars: readonly PriceBar[]): Map<string, PriceBar> {
  return new Map(bars.map((b) => [dateKey(b.ts), b]));
}

/**
 * A closed trade's net return minus SPY's return from its open on the entry
 * date to its close on the exit date, in percent. Null when the trade isn't
 * closed or SPY has no bar on either date.
 */
export function excessVsSpy(trade: Trade, spy: ReadonlyMap<string, PriceBar>): number | null {
  if (trade.outcome === "pending" || trade.netReturnPct === null || !trade.entryAt || !trade.exitAt) return null;
  const start = spy.get(dateKey(trade.entryAt));
  const end = spy.get(dateKey(trade.exitAt));
  if (!start || !end || !(start.open > 0)) return null;
  return trade.netReturnPct - ((end.close - start.open) / start.open) * 100;
}

/** The q-th quantile (0..1) of `values`, by linear interpolation. */
export function quantile(values: readonly number[], q: number): number | null {
  if (!(q >= 0 && q <= 1)) throw new Error("Quantile must be between 0 and 1.");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = q * (sorted.length - 1);
  const lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}
