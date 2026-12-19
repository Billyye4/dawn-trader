import { describe, expect, it } from "vitest";
import type { Trade } from "@/lib/backtest/engine";
import type { PriceBar } from "@/lib/indicators";
import { byDate, closedTrades, excessVsSpy, isoWeek, pooledMean, pooledTrades, quantile, Z95 } from "@/lib/research/stats";

const trade = (entryAt: string | null, exitAt: string | null, netReturnPct: number | null, outcome: Trade["outcome"] = "target"): Trade => ({
  signalAt: "2026-01-01T00:00:00.000Z", entryAt, exitAt, entry: 100, exit: 101, stop: 98, target: 103, outcome, netReturnPct,
});
const bar = (date: string, open: number, close: number): PriceBar => ({ ts: new Date(date + "T00:00:00Z"), open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 1 });

describe("pooledMean", () => {
  it("matches a hand-computed clustered standard error", () => {
    // Mean 3. Cluster residual totals: A (1-3)+(3-3) = -2, B -1, C +3. Sum of squares 14.
    // CR1: sqrt(3/2 * 14) / 4 = sqrt(21) / 4.
    const p = pooledMean([
      { value: 1, cluster: "A" }, { value: 3, cluster: "A" }, { value: 2, cluster: "B" }, { value: 6, cluster: "C" },
    ]);
    expect(p.n).toBe(4);
    expect(p.clusters).toBe(3);
    expect(p.mean).toBe(3);
    expect(p.se).toBeCloseTo(Math.sqrt(21) / 4, 12);
    expect(p.low).toBeCloseTo(3 - Z95 * Math.sqrt(21) / 4, 12);
    expect(p.high).toBeCloseTo(3 + Z95 * Math.sqrt(21) / 4, 12);
  });

  it("is wider when the same values sit in fewer clusters", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8];
    const apart = pooledMean(values.map((value, i) => ({ value, cluster: `w${i}` })));
    const together = pooledMean(values.map((value, i) => ({ value, cluster: i < 4 ? "low" : i < 6 ? "mid" : "high" })));
    expect(together.se!).toBeGreaterThan(apart.se!);
  });

  it("with one value per cluster, is the usual standard error with an n/(n-1) correction", () => {
    const values = [2, 4, 4, 4, 5, 5, 7, 9];
    const n = values.length, mean = 5;
    const sampleSd = Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
    expect(pooledMean(values.map((value, i) => ({ value, cluster: String(i) }))).se).toBeCloseTo(sampleSd / Math.sqrt(n), 12);
  });

  it("gives a mean but no interval for a single cluster or a single value", () => {
    expect(pooledMean([{ value: 1, cluster: "A" }, { value: 5, cluster: "A" }])).toMatchObject({ n: 2, clusters: 1, mean: 3, se: null, low: null, high: null });
    expect(pooledMean([{ value: 7, cluster: "A" }])).toMatchObject({ n: 1, mean: 7, se: null });
  });

  it("gives nothing for no values", () => {
    expect(pooledMean([])).toEqual({ n: 0, clusters: 0, mean: null, se: null, low: null, high: null });
  });

  it("rejects non-finite values", () => {
    expect(() => pooledMean([{ value: Number.NaN, cluster: "A" }])).toThrow(/Non-finite/);
    expect(() => pooledMean([{ value: Infinity, cluster: "A" }])).toThrow(/Non-finite/);
  });
});

describe("isoWeek", () => {
  it("numbers weeks the ISO way, including across new year", () => {
    expect(isoWeek("2026-12-19T00:00:00Z")).toBe("2026-W51");
    expect(isoWeek("2026-01-01T00:00:00Z")).toBe("2026-W01");
    expect(isoWeek("2025-12-29T00:00:00Z")).toBe("2026-W01"); // Monday of 2026's first week
    expect(isoWeek("2027-01-01T00:00:00Z")).toBe("2026-W53"); // 2026 has 53 weeks
    expect(isoWeek("2021-01-03T00:00:00Z")).toBe("2020-W53"); // a Sunday
  });

  it("puts Monday through Sunday in the same week", () => {
    const week = ["2026-12-14", "2026-12-15", "2026-12-18", "2026-12-20"].map((d) => isoWeek(d + "T00:00:00Z"));
    expect(new Set(week).size).toBe(1);
    expect(isoWeek("2026-12-21T00:00:00Z")).not.toBe(week[0]);
  });

  it("rejects an invalid date", () => {
    expect(() => isoWeek("not a date")).toThrow(/Invalid date/);
  });
});

describe("closed trades", () => {
  it("leaves out pending trades and trades without a return or dates", () => {
    const trades = [
      trade("2026-03-02T00:00:00.000Z", "2026-03-04T00:00:00.000Z", 2),
      trade("2026-03-02T00:00:00.000Z", null, null, "pending"),
      trade(null, null, null, "pending"),
    ];
    expect(closedTrades(trades)).toHaveLength(1);
    expect(pooledTrades(trades).n).toBe(1);
  });

  it("clusters pooled trades by the week they were entered", () => {
    const p = pooledTrades([
      trade("2026-03-02T00:00:00.000Z", "2026-03-04T00:00:00.000Z", 1),
      trade("2026-03-05T00:00:00.000Z", "2026-03-09T00:00:00.000Z", 3), // same week as the first
      trade("2026-03-10T00:00:00.000Z", "2026-03-12T00:00:00.000Z", -1),
    ]);
    expect(p.clusters).toBe(2);
    expect(p.mean).toBe(1);
  });
});

describe("excessVsSpy", () => {
  const spy = byDate([bar("2026-03-02", 100, 100.5), bar("2026-03-03", 100.5, 100.8), bar("2026-03-04", 100.8, 101)]);

  it("is the trade's return minus SPY's from the entry open to the exit close", () => {
    expect(excessVsSpy(trade("2026-03-02T00:00:00.000Z", "2026-03-04T00:00:00.000Z", 2), spy)).toBeCloseTo(1, 12);
    expect(excessVsSpy(trade("2026-03-02T00:00:00.000Z", "2026-03-04T00:00:00.000Z", -1), spy)).toBeCloseTo(-2, 12);
  });

  it("is null when SPY has no bar on either date, or the trade isn't closed", () => {
    expect(excessVsSpy(trade("2026-03-02T00:00:00.000Z", "2026-03-05T00:00:00.000Z", 2), spy)).toBeNull();
    expect(excessVsSpy(trade("2026-03-01T00:00:00.000Z", "2026-03-04T00:00:00.000Z", 2), spy)).toBeNull();
    expect(excessVsSpy(trade("2026-03-02T00:00:00.000Z", null, null, "pending"), spy)).toBeNull();
  });
});

describe("quantile", () => {
  it("interpolates between sorted values", () => {
    expect(quantile([4, 1, 3, 2], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.95)).toBeCloseTo(3.85, 12);
    expect(quantile([1, 2, 3, 4], 0)).toBe(1);
    expect(quantile([1, 2, 3, 4], 1)).toBe(4);
    expect(quantile([7], 0.95)).toBe(7);
  });

  it("is null for no values and rejects a quantile outside 0..1", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(() => quantile([1], 1.5)).toThrow();
    expect(() => quantile([1], Number.NaN)).toThrow();
  });
});
