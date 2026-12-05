import { describe, expect, it } from "vitest";
import { backtest, VALIDATION, wilson } from "@/lib/backtest/engine";
import type { PriceBar } from "@/lib/indicators";
import { screen, type ScreenSignal } from "@/lib/screen/rules";

const cfg = { ...VALIDATION, minSamples: 1, minWilsonLow: 0, maxHoldingBars: 2 };
const bar = (date: string, open = 100, high = 101, low = 99, close = 100): PriceBar =>
  ({ ts: new Date(date + "T00:00:00Z"), open, high, low, close, volume: 100 });
const yes: ScreenSignal = { ...screen([]), passed: true, failedRule: null,
  indicators: { ...screen([]).indicators, atr14: 1 } };
const once = (prefix: readonly PriceBar[]) => ({ ...yes, passed: prefix.length === 1 });
const seed = bar("2025-12-01", 90, 91, 89, 90);

describe("Wilson range", () => {
  it("matches the 12-of-20 reference and handles zero observations and extremes", () => {
    expect(wilson(12, 20)!.low).toBeCloseTo(0.38658, 4);
    expect(wilson(12, 20)!.high).toBeCloseTo(0.78119, 4);
    expect(wilson(0, 0)).toBeNull();
    expect(wilson(0, 20)!.low).toBeCloseTo(0);
    expect(wilson(20, 20)!.high).toBeCloseTo(1);
    expect(() => wilson(21, 20)).toThrow();
  });
});
describe("daily-bar fills", () => {
  it("enters next open, rebases ATR levels, and subtracts round-trip costs", () => {
    const r = backtest([seed, bar("2025-12-02", 100, 104, 99)], "in-sample", cfg, once);
    expect(r.trades[0]).toMatchObject({ entry: 100, stop: 98, target: 103, outcome: "target" });
    expect(r.avgNetReturnPct).toBeCloseTo(2.8);
    expect(r.hits).toBe(1);
    expect(r.passed).toBe(true);
  });
  it("counts a day touching both stop and target as a stop", () => {
    const r = backtest([seed, bar("2025-12-02", 100, 104, 97)], "in-sample", cfg, once);
    expect(r.trades[0].outcome).toBe("stop");
    expect(r.avgNetReturnPct).toBeCloseTo(-2.2);
  });
  it("fills stop gaps at open and caps favorable target gaps at target", () => {
    const start = [seed, bar("2025-12-02")];
    expect(backtest([...start, bar("2025-12-03", 95, 96, 94, 95)], "in-sample", cfg, once).trades[0].exit).toBe(95);
    expect(backtest([...start, bar("2025-12-03", 105, 106, 104, 105)], "in-sample", cfg, once).trades[0].exit).toBe(103);
  });
  it("marks unobserved exits pending and excludes them from estimates", () => {
    const r = backtest([seed, bar("2025-12-02")], "in-sample", cfg, once);
    expect(r).toMatchObject({ samples: 0, pending: 1, hitRate: null, avgNetReturnPct: null, passed: false });
    expect(backtest([seed], "in-sample", cfg, once).trades[0].entryAt).toBeNull();
  });
  it("times out on the exact holding bar; a profitable timeout is not a target hit", () => {
    const r = backtest([seed, bar("2025-12-02"), bar("2025-12-03", 100, 102, 99, 101)], "in-sample", cfg, once);
    expect(r.trades[0]).toMatchObject({ outcome: "time", exit: 101 });
    expect(r.hits).toBe(0);
    expect(r.avgNetReturnPct).toBeCloseTo(0.8);
  });
  it("does not overlap positions or manufacture exits at the history boundary", () => {
    const bars = [seed, bar("2025-12-02"), bar("2025-12-03"), bar("2025-12-04"), bar("2025-12-05")];
    const r = backtest(bars, "in-sample", cfg, () => yes);
    expect(r.trades).toHaveLength(2);
    expect(r.trades[0].exitAt).toBe("2025-12-03T00:00:00.000Z");
    expect(r.trades[1].signalAt).toBe("2025-12-04T00:00:00.000Z");
    expect(r.pending).toBe(1);
  });
  it("does not let training outcomes leak across the frozen cutoff", () => {
    const bars = [bar("2025-12-30"), bar("2025-12-31"), bar("2026-01-01", 100, 104, 99)];
    const train = backtest(bars, "in-sample", cfg, once);
    expect(train.samples).toBe(0);
    expect(train.pending).toBe(1);
    const holdout = backtest(bars, "holdout", cfg, prefix => ({ ...yes, passed: prefix.length === 3 }));
    expect(holdout.trades[0].signalAt).toBe("2026-01-01T00:00:00.000Z");
    expect(holdout.samples).toBe(0);
  });
  it("the signal callback never receives bars after the signal date", () => {
    const sizes: number[] = [];
    backtest([seed, bar("2025-12-02"), bar("2025-12-03")], "in-sample", cfg, prefix => {
      sizes.push(prefix.length);
      return { ...yes, passed: false };
    });
    expect(sizes).toEqual([1, 2, 3]);
  });
  it("costs can erase an edge; all three gates are enforced", () => {
    const bars = [seed, bar("2025-12-02", 100, 104, 99)];
    expect(backtest(bars, "in-sample", VALIDATION, once).failedRule).toBe("min-samples");
    expect(backtest(bars, "in-sample", { ...cfg, minWilsonLow: 0.5 }, once).failedRule).toBe("wilson-lower-bound");
    expect(backtest(bars, "in-sample", { ...cfg, costBps: 400 }, once).failedRule).toBe("nonpositive-net-return");
    expect(() => backtest(bars, "in-sample", { ...cfg, costBps: NaN }, once)).toThrow();
  });
});
