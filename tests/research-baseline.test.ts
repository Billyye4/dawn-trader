import { describe, expect, it } from "vitest";
import { backtest, VALIDATION } from "@/lib/backtest/engine";
import { canEnter, precompute, randomTrades, rng, ruleTrades, signalCounts } from "@/lib/research/baseline";
import { ONE_PERIOD } from "@/lib/research/crosscheck";
import { closedTrades } from "@/lib/research/stats";
import { screen } from "@/lib/screen/rules";
import { walk } from "./helpers/bars";

const bars = walk(7, 400);
const signals = precompute(bars);

describe("precomputed rule signals", () => {
  it("give exactly the trades backtest() gives with the rule, over one period", () => {
    expect(ruleTrades(bars, signals, "in-sample", ONE_PERIOD)).toEqual(backtest(bars, "in-sample", ONE_PERIOD).trades);
  });

  it("give exactly backtest()'s holdout trades too", () => {
    const span = walk(11, 400, "2025-03-03");
    expect(ruleTrades(span, precompute(span), "holdout", VALIDATION)).toEqual(backtest(span, "holdout", VALIDATION).trades);
  });

  it("are each computed from that bar and earlier ones only", () => {
    const later = [...bars.slice(0, 200), ...walk(99, 200, "2030-01-07")];
    const again = precompute(later);
    for (let i = 0; i < 200; i++) expect(again[i]).toEqual(signals[i]);
  });

  it("must line up one to one with the bars", () => {
    expect(() => ruleTrades(bars, signals.slice(1), "in-sample", ONE_PERIOD)).toThrow(/One signal per bar/);
    expect(() => randomTrades(bars, signals.slice(1), 0.1, rng(1), "in-sample", ONE_PERIOD)).toThrow(/One signal per bar/);
  });
});

describe("which bars could enter", () => {
  it("needs 50 bars of history and a positive ATR", () => {
    expect(canEnter(screen(bars.slice(0, 49)))).toBe(false);
    expect(canEnter(screen(bars.slice(0, 50)))).toBe(true);
  });

  it("counts the bars that could enter and the rule's signals among them", () => {
    const c = signalCounts(signals);
    expect(c.possible).toBe(bars.length - 49);
    expect(c.signalled).toBe(signals.filter((s) => s.passed).length);
    expect(c.signalled).toBeGreaterThan(0);
    expect(c.signalled).toBeLessThan(c.possible);
  });
});

describe("rng", () => {
  it("repeats for the same seed and differs between seeds", () => {
    const a = rng(5), b = rng(5), c = rng(6);
    const seqA = Array.from({ length: 20 }, a), seqB = Array.from({ length: 20 }, b), seqC = Array.from({ length: 20 }, c);
    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
  });

  it("stays in [0, 1) and spreads out", () => {
    const next = rng(42);
    const draws = Array.from({ length: 10_000 }, next);
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...draws)).toBeLessThan(1);
    const mean = draws.reduce((s, x) => s + x, 0) / draws.length;
    expect(mean).toBeGreaterThan(0.48);
    expect(mean).toBeLessThan(0.52);
  });

  it("rejects a seed that isn't an integer", () => {
    expect(() => rng(1.5)).toThrow(/integer/);
  });
});

describe("random-entry baseline", () => {
  it("is the same for the same seed and differs for another", () => {
    const a = randomTrades(bars, signals, 0.2, rng(3), "in-sample", ONE_PERIOD);
    const b = randomTrades(bars, signals, 0.2, rng(3), "in-sample", ONE_PERIOD);
    const c = randomTrades(bars, signals, 0.2, rng(4), "in-sample", ONE_PERIOD);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("enters when the draw is below the rate, and never at rate 0", () => {
    expect(randomTrades(bars, signals, 0, rng(1), "in-sample", ONE_PERIOD)).toEqual([]);
    expect(randomTrades(bars, signals, 0.4, () => 0.5, "in-sample", ONE_PERIOD)).toEqual([]);
    expect(randomTrades(bars, signals, 0.6, () => 0.5, "in-sample", ONE_PERIOD).length).toBeGreaterThan(0);
  });

  it("never enters before a bar could enter", () => {
    const trades = randomTrades(bars, signals, 1, rng(1), "in-sample", ONE_PERIOD);
    expect(trades[0].signalAt).toBe(bars[49].ts.toISOString());
  });

  it("holds one position at a time, like the rule", () => {
    const trades = closedTrades(randomTrades(bars, signals, 1, rng(1), "in-sample", ONE_PERIOD));
    expect(trades.length).toBeGreaterThan(5);
    for (let i = 1; i < trades.length; i++) expect(trades[i].entryAt! > trades[i - 1].exitAt!).toBe(true);
  });

  it("uses the rule's exits: stop and target at 2 and 3 ATR from the entry open", () => {
    for (const t of closedTrades(randomTrades(bars, signals, 0.3, rng(9), "in-sample", ONE_PERIOD))) {
      const i = bars.findIndex((b) => b.ts.toISOString() === t.signalAt);
      const atr = signals[i].indicators.atr14!;
      expect(t.stop).toBeCloseTo(t.entry! - 2 * atr, 9);
      expect(t.target).toBeCloseTo(t.entry! + 3 * atr, 9);
    }
  });

  it("enters more often at a higher rate", () => {
    const few = randomTrades(bars, signals, 0.02, rng(2), "in-sample", ONE_PERIOD).length;
    const many = randomTrades(bars, signals, 0.5, rng(2), "in-sample", ONE_PERIOD).length;
    expect(many).toBeGreaterThan(few);
  });

  it("rejects a rate outside 0..1", () => {
    expect(() => randomTrades(bars, signals, 1.2, rng(1), "in-sample", ONE_PERIOD)).toThrow(/Rate/);
    expect(() => randomTrades(bars, signals, -0.1, rng(1), "in-sample", ONE_PERIOD)).toThrow(/Rate/);
  });
});
