// The exit test on whole made-up markets: useless exits shouldn't pass, and a
// large real effect should. The note's own check used far more markets; this is
// a small repeat, so a change that breaks the method shows up here.

import { describe, expect, it } from "vitest";
import { difference, judgeExits, runExits } from "@/lib/research/exit-v1";
import { prepare } from "@/lib/research/hold-v1";
import { madeUpMarket, type MarketKind } from "./helpers/markets";

function market(seed: number, kind: MarketKind) {
  const made = madeUpMarket(seed, 75, 1255, kind), signals = new Map(made.stocks.map((s) => [s.bars as unknown, s.signals]));
  return prepare(made.stocks.map((s, i) => ({ symbol: `S${String(i).padStart(2, "0")}`, bars: s.bars })), made.spy, (bars) => signals.get(bars)!);
}
const judge = (seed: number, kind: MarketKind) => new Map(judgeExits(market(seed, { ...kind, smooth: true }), 25, 0).map((c) => [c.id, c]));
const JUMPY: MarketKind = { uneven: 0.0004, rough: true };

describe("made-up markets", () => {
  it("passes no exit where nothing works", () => {
    let passes = 0;
    for (let m = 0; m < 9; m++) if ([...judge(21_000 + m, [{}, { uneven: 0.0004 }, JUMPY][m % 3]).values()].some((c) => c.passes)) passes++;
    expect(passes).toBeLessThanOrEqual(1); // of 9
  }, 60_000);

  it("passes trailing stops where strong stocks keep rising, and not the exit that keeps losers", () => {
    for (let m = 0; m < 4; m++) {
      const r = judge(22_000 + m, { ...JUMPY, strengthPays: 0.002 });
      expect(r.get("trail-10")!.passes).toBe(true);
      expect(r.get("yours+limit")!.main.difference!).toBeGreaterThan(r.get("yours")!.main.difference!);
    }
  }, 60_000);

  it("passes no loss limit where falling stocks bounce back", () => {
    for (let m = 0; m < 4; m++) {
      const r = judge(23_000 + m, { ...JUMPY, strengthPays: -0.002 });
      expect(r.get("yours")!.passes).toBe(true);
      expect(r.get("yours")!.main.difference!).toBeGreaterThan(r.get("yours+limit")!.main.difference!);
    }
  }, 60_000);

  it("prices that move smoothly don't flatter a loss limit; prices that jump in steps do", () => {
    const limit = (smooth: boolean) => {
      let sum = 0;
      for (let m = 0; m < 8; m++) {
        const runs = runExits(market(24_000 + m, { ...JUMPY, smooth }), 15, { reading: "main", costBps: 0 }, 50, ["yours", "yours+limit"]);
        sum += difference(runs.get("yours+limit")!.average, runs.get("yours")!.average).difference! / 8;
      }
      return sum;
    };
    expect(limit(false) - limit(true)).toBeGreaterThan(1.5);
  }, 60_000);

  it("smooth highs and lows stay outside the open and close, and are wider than the steps show", () => {
    const range = (smooth: boolean) => {
      const bars = madeUpMarket(5, 10, 500, { smooth }).stocks.flatMap((s) => s.bars);
      for (const b of bars) if (!(b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close) && b.low > 0)) expect(b).toBe("a valid day");
      return bars.reduce((sum, b) => sum + Math.log(b.high / b.low), 0) / bars.length;
    };
    expect(range(true) / range(false)).toBeGreaterThan(1.15);
    expect(range(true) / range(false)).toBeLessThan(1.6);
  });
});
