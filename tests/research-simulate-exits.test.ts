import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VALIDATION } from "@/lib/backtest/engine";
import { DEFAULT_LIMITS } from "@/lib/checklist/limits";
import type { PriceBar } from "@/lib/indicators";
import { precompute, ruleTrades } from "@/lib/research/baseline";
import { ONE_PERIOD } from "@/lib/research/crosscheck";
import { simulateExits, type Exits } from "@/lib/research/simulate-exits";
import { EXITS } from "@/lib/research/trend-v2";
import { walk } from "./helpers/bars";

const V1: Exits = { stopAtr: 2, targetAtr: 3, maxBars: 20, sameDayStopPct: null };

/** Bars from [open, high, low, close] rows on consecutive days. */
const bars = (...rows: [number, number, number, number][]): PriceBar[] =>
  rows.map(([open, high, low, close], i) => ({ ts: new Date(Date.UTC(2026, 0, 5 + i)), open, high, low, close, volume: 1 }));
const flat: [number, number, number, number] = [100, 100.5, 99.5, 100];
const first = (i: number) => (i === 0 ? 1 : null); // one signal on bar 0, ATR 1
const one = (rows: [number, number, number, number][], x: Exits) => simulateExits(bars(flat, ...rows), first, x, 0)[0];

describe("simulateExits", () => {
  it("gives exactly the live engine's trades with trend-v1's exits (property)", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1e6 }), fc.integer({ min: 40, max: 260 }), fc.constantFrom(0.01, 0.03, 0.12), (seed, n, swing) => {
      const b = walk(seed, n, "2021-01-04", swing), signals = precompute(b);
      const mine = simulateExits(b, (i) => (signals[i].passed ? signals[i].indicators.atr14 : null), V1, VALIDATION.costBps);
      expect(mine).toEqual(ruleTrades(b, signals, "in-sample", ONE_PERIOD));
    }), { numRuns: 25 });
  });

  // Entry 100, ATR 1, so the stop is 98, the target 103 and a severe drop 96.
  const live: Exits = { ...V1, sameDayStopPct: 200 };
  it("holds an ordinary stop or target on the day of purchase", () => {
    expect(one([[100, 101, 97, 97.5], [99, 100, 98.5, 99]], live)).toMatchObject({ outcome: "pending", exitAt: null });
    expect(one([[100, 104, 99, 103.5], [102, 102.5, 101, 102]], live)).toMatchObject({ outcome: "pending" });
    expect(one([[100, 101, 97, 97.5]], V1)).toMatchObject({ outcome: "stop", exit: 98 });
    expect(one([[100, 104, 99, 103.5]], V1)).toMatchObject({ outcome: "target", exit: 103 });
  });

  it("sells on the day of purchase only once the loss reaches twice the stop distance", () => {
    expect(one([[100, 101, 96.01, 97]], live).outcome).toBe("pending");
    expect(one([[100, 101, 96, 97]], live)).toMatchObject({ outcome: "stop", exit: 96, netReturnPct: -4 });
    expect(one([[100, 101, 90, 91]], live)).toMatchObject({ outcome: "stop", exit: 96 }); // sold on the way down, not at the low
  });

  it("sells a held stop or target at the next open", () => {
    expect(one([[100, 101, 97, 97.5], [97, 98, 96, 97]], live)).toMatchObject({ outcome: "stop", exit: 97 });
    expect(one([[100, 104, 99, 103.5], [103.5, 104, 103, 103]], live)).toMatchObject({ outcome: "target", exit: 103 });
  });

  it("after the first day: gaps fill at the open, a stop comes before a target, a target never fills above itself", () => {
    const day1: [number, number, number, number] = [100, 101, 99, 100];
    expect(one([day1, [95, 96, 94, 95]], live)).toMatchObject({ outcome: "stop", exit: 95 });
    expect(one([day1, [105, 106, 104, 105]], live)).toMatchObject({ outcome: "target", exit: 103 });
    expect(one([day1, [100, 104, 97, 100]], live)).toMatchObject({ outcome: "stop", exit: 98 });
    expect(one([day1, [100, 103, 99, 100]], live)).toMatchObject({ outcome: "target", exit: 103 });
  });

  it("sells at the close of the last allowed day, counting the day of purchase as 1", () => {
    const calm: [number, number, number, number] = [100, 101, 99, 100.5];
    const x = { ...live, maxBars: 3 };
    expect(one([calm, calm], x).outcome).toBe("pending");
    const t = one([calm, calm, calm, calm], x);
    expect(t).toMatchObject({ outcome: "time", exit: 100.5 });
    expect(t.exitAt).toBe(bars(flat, calm, calm, calm)[3].ts.toISOString());
  });

  it("takes the cost off, never overlaps trades, and leaves out an impossible stop", () => {
    const calm: [number, number, number, number] = [100, 101, 99, 100];
    const many = simulateExits(bars(...Array(12).fill(calm)), () => 1, { ...live, maxBars: 3 }, 20);
    expect(many[0].netReturnPct).toBeCloseTo(-0.2);
    const closed = many.filter((t) => t.exitAt !== null);
    expect(closed.length).toBeGreaterThan(1);
    for (let i = 1; i < many.length; i++) expect(many[i].signalAt > many[i - 1].exitAt!).toBe(true);
    expect(simulateExits(bars(flat, calm), () => 60, live, 0)).toEqual([expect.objectContaining({ entryAt: null, outcome: "pending" })]);
  });

  it.each([
    [{ stopAtr: 0 }], [{ targetAtr: -1 }], [{ maxBars: 0 }], [{ maxBars: 1.5 }], [{ maxBars: 1 }], [{ sameDayStopPct: 99 }], [{ stopAtr: NaN }],
  ])("refuses invalid exits %j", (bad) => {
    expect(() => simulateExits(bars(flat), first, { ...live, ...bad }, 0)).toThrow(/Invalid exits/);
  });
  it("refuses an invalid cost", () => expect(() => simulateExits(bars(flat), first, live, -1)).toThrow(/Invalid exits/));
});

describe("the candidates' exits fit the live checklist", () => {
  it.each(Object.entries(EXITS))("%s clears the reward-to-risk minimum and uses the live day-of-purchase rule", (_id, x) => {
    expect(x.targetAtr / x.stopAtr).toBeGreaterThanOrEqual(DEFAULT_LIMITS.minRewardToRisk);
    expect(x.sameDayStopPct).toBe(DEFAULT_LIMITS.sameDayStopPct);
  });
});
