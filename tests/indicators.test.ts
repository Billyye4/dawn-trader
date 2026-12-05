import { describe, expect, it } from "vitest";
import { atr, rsi, sma, validateBars, type PriceBar } from "@/lib/indicators";
import { screen } from "@/lib/screen/rules";

const b = (i: number, close: number): PriceBar => ({
  ts: new Date(Date.UTC(2025, 0, i + 1)), open: close, high: close + 1, low: close - 1, close, volume: 100,
});

describe("indicators", () => {
  it("uses only the requested trailing window and reports warmup", () => {
    expect(sma([99, 1, 2, 3], 3)).toBe(2);
    expect(sma([1], 2)).toBeNull();
    expect(() => sma([1], 0)).toThrow();
    expect(rsi([1, 2], 2)).toBeNull();
    expect(atr([b(0, 10)], 2)).toBeNull();
  });
  it("matches hand-computed Wilder RSI including its recursive update", () => {
    expect(rsi([1, 2, 1, 3, 2], 4)).toBeCloseTo(60);
    expect(rsi([1, 2, 1, 3, 2, 4], 4)).toBeCloseTo(73.913043478);
    expect(rsi([1, 1, 1], 2)).toBe(50);
    expect(rsi([1, 2, 3], 2)).toBe(100);
    expect(rsi([3, 2, 1], 2)).toBe(0);
  });
  it("includes price gaps in true range and Wilder smoothing", () => {
    const bars = [b(0, 10), { ...b(1, 13), low: 12, high: 14 }, { ...b(2, 14), low: 13, high: 15 }];
    expect(atr(bars.slice(0, 2), 2)).toBe(3);
    expect(atr(bars, 2)).toBe(2.5);
  });
  it("rejects bad prices, duplicates, reversed dates and NaN", () => {
    for (const bars of [[b(0, 10), b(0, 11)], [b(1, 10), b(0, 11)], [{ ...b(0, 10), high: 1 }], [{ ...b(0, 10), volume: NaN }]]) {
      expect(() => validateBars(bars)).toThrow();
    }
  });
});

describe("versioned screening", () => {
  it("fails short history without turning absent indicators into zero", () => {
    expect(screen([]).failedRule).toBe("insufficient-history-or-volatility");
    expect(screen([]).indicators.sma50).toBeNull();
  });
  it("scores named rules, uses PRIOR volume, and computes ATR risk levels", () => {
    const bars = Array.from({ length: 60 }, (_, i) => b(i, 50 + i * 0.03 + (i % 2 ? 0.5 : -0.5)));
    bars[bars.length - 1].volume = 200;
    const out = screen(bars);
    expect(out.passed).toBe(true);
    expect(out.score).toBe(100);
    expect(out.indicators.averageVolume20).toBe(100);
    expect(out.stop).toBeCloseTo(bars.at(-1)!.close - 2 * out.indicators.atr14!);
    bars[bars.length - 1].volume = 0;
    expect(screen(bars).failedRule).toBe("volume");
    expect(screen(bars).score).toBe(67);
  });
  it("past signals are identical when future bars are truncated or changed", () => {
    const bars = Array.from({ length: 100 }, (_, i) => b(i, 50 + i * 0.03 + (i % 2 ? 0.5 : -0.5)));
    const changed = bars.map((bar, i) => i >= 70 ? b(i, 500 + i) : bar);
    for (let i = 50; i < 70; i++) {
      expect(screen(bars.slice(0, i + 1))).toEqual(screen(changed.slice(0, i + 1)));
    }
  });
});
