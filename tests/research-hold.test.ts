// The hold test: three ways to treat a stock after 20 trading days, each run as
// a pretend account. All prices are made up.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VALIDATION } from "@/lib/backtest/engine";
import { DEFAULT_LIMITS } from "@/lib/checklist/limits";
import type { PriceBar } from "@/lib/indicators";
import { formatHold } from "@/lib/research/format-hold";
import {
  chooseVersion, compare, dailyReturns, drawList, HOLD_V1, holdSignals, prepare, runAccount, runHoldDesign, runVersions, VERSIONS, worstDrop,
  type AccountRules, type DaySignal, type Stock,
} from "@/lib/research/hold-v1";
import { simulateExits } from "@/lib/research/simulate-exits";
import { CHECK_STOCKS, LEARN_V2, TEST_V2 } from "@/lib/research/universe";
import { screen } from "@/lib/screen/rules";
import { walk } from "./helpers/bars";
import { madeUpMarket, weekdays } from "./helpers/markets";

const FREE: AccountRules = { ...HOLD_V1, costBps: 0 };
const dates = weekdays(200, "2024-01-01");

/** A stock that sits at 100 with an ATR of 2, so it's bought at 100 with a stop at 96 and a target at 106. */
function flat(symbol: string, days: number, change: {
  signals?: Record<number, Partial<DaySignal>>;
  /** Trend strength on every day without a signal of its own. */
  strength?: number;
  bars?: Record<number, Partial<PriceBar> | null>;
} = {}): Stock {
  const bars: (PriceBar | null)[] = [], signals: (DaySignal | null)[] = [];
  for (let d = 0; d < days; d++) {
    const own = change.bars?.[d];
    bars.push(own === null ? null : { ts: dates[d], open: 100, high: 100, low: 100, close: 100, volume: 1, ...own });
    signals.push(own === null ? null : { atr: 2, strength: change.strength ?? 1, passes: false, ...change.signals?.[d] });
  }
  return { symbol, bars, signals };
}
const buyOn = (d: number, strength = 1) => ({ [d]: { passes: true, strength } });
const short = (a: ReturnType<typeof runAccount>) => a.trades.map((t) => [t.symbol, t.boughtDay, t.soldDay, t.exit, t.outcome]);

describe("day 20", () => {
  const stock = flat("A", 40, { signals: buyOn(0), bars: { 20: { open: 101, high: 102, low: 100, close: 101.5 } } });

  it("sells at that day's close in the first version, counting the day of purchase as 1", () => {
    const a = runAccount([stock], 40, "sell-at-20");
    expect(short(a)).toEqual([["A", 1, 20, 101.5, "time"]]);
    expect(a.trades[0].bars).toBe(20);
    expect(short(runAccount([stock], 20, "sell-at-20"))).toEqual([["A", 1, null, null, "held"]]); // through day 19
  });

  it("keeps the stock in the other two when nothing else is waiting", () => {
    for (const v of ["hold", "swap"] as const) {
      const a = runAccount([stock], 40, v);
      expect(short(a)).toEqual([["A", 1, null, null, "held"]]);
      expect(a.trades[0].bars).toBe(39);
    }
  });

  it("a stop or target on day 20 comes first", () => {
    for (const v of VERSIONS) {
      expect(short(runAccount([flat("A", 40, { signals: buyOn(0), bars: { 20: { low: 95 } } })], 40, v))).toEqual([["A", 1, 20, 96, "stop"]]);
      expect(short(runAccount([flat("A", 40, { signals: buyOn(0), bars: { 20: { high: 107 } } })], 40, v))).toEqual([["A", 1, 20, 106, "target"]]);
    }
  });

  it("counts only days the stock has a price", () => {
    const a = runAccount([flat("A", 40, { signals: buyOn(0), bars: { 5: null, 6: null } })], 40, "sell-at-20");
    expect(short(a)).toEqual([["A", 1, 22, 100, "time"]]);
  });
});

describe("stops and targets", () => {
  const sold = (bars: Record<number, Partial<PriceBar>>) => short(runAccount([flat("A", 40, { signals: buyOn(0), bars })], 40, "hold"));

  it("sells at the stop or target, a gap past the stop at the open, and a stop before a target", () => {
    expect(sold({ 3: { low: 96 } })).toEqual([["A", 1, 3, 96, "stop"]]);
    expect(sold({ 3: { low: 96.01 } })).toEqual([["A", 1, null, null, "held"]]);
    expect(sold({ 3: { high: 106 } })).toEqual([["A", 1, 3, 106, "target"]]);
    expect(sold({ 3: { high: 105.99 } })).toEqual([["A", 1, null, null, "held"]]);
    expect(sold({ 3: { open: 90, low: 89, close: 91 } })).toEqual([["A", 1, 3, 90, "stop"]]);
    expect(sold({ 3: { open: 110, high: 112, close: 111 } })).toEqual([["A", 1, 3, 106, "target"]]);
    expect(sold({ 3: { low: 95, high: 107 } })).toEqual([["A", 1, 3, 96, "stop"]]);
  });

  it("on the day of purchase sells only on twice the stop distance", () => {
    expect(sold({ 1: { low: 92.01, high: 120 } })).toEqual([["A", 1, null, null, "held"]]);
    expect(sold({ 1: { low: 92 } })).toEqual([["A", 1, 1, 92, "stop"]]);
  });
});

describe("buying", () => {
  it("buys the strongest first, at the next open, up to three", () => {
    const stocks = [1, 3, 2, 5].map((strength, i) => flat("ABCD"[i], 10, { signals: buyOn(0, strength) }));
    expect(runAccount(stocks, 10, "hold").trades.map((t) => [t.symbol, t.boughtDay])).toEqual([["D", 1], ["B", 1], ["C", 1]]);
  });

  it("breaks an exact tie by symbol, whatever the list's order", () => {
    const stocks = [..."DBCA"].map((s) => flat(s, 10, { signals: buyOn(0) }));
    expect(runAccount(stocks, 10, "hold").trades.map((t) => t.symbol)).toEqual(["A", "B", "C"]);
  });

  it("puts a quarter of the account in each, and takes half the cost on each side", () => {
    const a = runAccount([flat("A", 30, { signals: buyOn(0), bars: { 5: { high: 106 } } })], 30, "hold");
    expect(a.trades[0].paid).toBe(0.25);
    expect(a.trades[0].received).toBeCloseTo(0.25 * 0.999 * 1.06 * 0.999, 12);
    expect(a.value.at(-1)).toBeCloseTo(0.75 + 0.25 * 0.999 * 1.06 * 0.999, 12);
    expect(a.value[1]).toBeCloseTo(0.75 + 0.25 * 0.999, 12); // marked at the close, buying cost already gone
    expect(a.costs).toBeCloseTo(0.25 * 0.001 + (0.25 * 0.999 * 1.06 * 0.001) / a.value[4], 12);
  });

  it("sizes each buy on the account's value at the last close, and never spends more cash than it has", () => {
    const a = runAccount([flat("A", 30, { signals: buyOn(0), bars: { 5: { high: 106 } } }), flat("Z", 30, { signals: buyOn(8) })], 30, "hold");
    expect(a.trades[1].paid).toBeCloseTo(0.25 * a.value[8], 12);
    expect(a.value[8]).toBeGreaterThan(1.01);
    const all = [..."ABC"].map((s) => flat(s, 30, { signals: buyOn(0) }));
    const b = runAccount(all, 30, "hold", { ...FREE, share: 0.4 });
    expect(b.trades.map((t) => t.paid)).toEqual([0.4, 0.4, expect.closeTo(0.2, 12)]);
    expect(b.cash).toBeCloseTo(0, 12);
  });

  it("skips a stock with no price the next day, or whose stop would be zero or less", () => {
    expect(runAccount([flat("A", 10, { signals: buyOn(0), bars: { 1: null } })], 10, "hold").trades).toEqual([]);
    expect(runAccount([flat("A", 10, { signals: { 0: { passes: true, atr: 50 } } })], 10, "hold").trades).toEqual([]);
    expect(runAccount([flat("A", 10, { signals: { 0: { passes: true, atr: 49.9 } } })], 10, "hold").trades).toHaveLength(1);
  });

  it("never picks a stock it holds, or one sold that day", () => {
    const always = Object.fromEntries(Array.from({ length: 30 }, (_, d) => [d, { passes: true }]));
    const a = runAccount([flat("A", 30, { signals: always, bars: { 4: { low: 96 } } })], 30, "hold");
    expect(a.trades.map((t) => [t.boughtDay, t.soldDay])).toEqual([[1, 4], [6, null]]); // day 4's signal is ignored, day 5's isn't
  });

  it("fills a freed place at the open after the sale", () => {
    const three = [..."ABC"].map((s) => flat(s, 10, { signals: buyOn(0, 5), bars: s === "A" ? { 3: { low: 96 } } : {} }));
    const next = flat("Z", 10, { signals: { 2: { passes: true }, 3: { passes: true } } });
    expect(runAccount([...three, next], 10, "hold").trades.at(-1)).toMatchObject({ symbol: "Z", boughtDay: 4 });
  });
});

describe("swapping", () => {
  // A, B and C are bought on day 1, so day 20 is the first a swap can be decided on, and day 21 the first it happens.
  const held = (strengths: [number, number, number], bars: Record<number, Partial<PriceBar> | null> = {}) =>
    [..."ABC"].map((s, i) => flat(s, 60, { strength: strengths[i], signals: buyOn(0, 9), bars: s === "A" ? bars : {} }));
  const swaps = (stocks: Stock[], v: "hold" | "swap" = "swap") => runAccount(stocks, 60, v).trades.filter((t) => t.outcome === "swap").map((t) => [t.symbol, t.soldDay, t.bars]);

  it("sells the weakest at the next open and buys the stronger one in the same open", () => {
    const a = runAccount([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(20, 1.1) })], 60, "swap");
    expect(short(a)).toEqual([["A", 1, 21, 100, "swap"], ["B", 1, null, null, "held"], ["C", 1, null, null, "held"], ["Z", 21, null, null, "held"]]);
  });

  it("not before day 20, and never in the hold version", () => {
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(19, 9) })])).toEqual([]);
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(20, 9) })])).toEqual([["A", 21, 21]]);
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(20, 9) })], "hold")).toEqual([]);
  });

  it("only for a stock that passes and is strictly stronger", () => {
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(20, 1) })])).toEqual([]);
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: { 20: { passes: false, strength: 9 } } })])).toEqual([]);
  });

  it("only when all three places are full", () => {
    const two = held([1, 2, 3]).slice(0, 2);
    const a = runAccount([...two, flat("Z", 60, { signals: buyOn(20, 9) })], 60, "swap");
    expect(short(a)).toEqual([["A", 1, null, null, "held"], ["B", 1, null, null, "held"], ["Z", 21, null, null, "held"]]);
  });

  it("leaves alone a weaker stock it bought more recently", () => {
    // C is stopped out on day 5 and D takes its place on day 6. On day 20 D is the weakest, but only 15 days old.
    const c = flat("C", 60, { strength: 3, signals: buyOn(0, 9), bars: { 5: { low: 96 } } });
    const d = flat("D", 60, { strength: 0, signals: buyOn(5, 9) });
    expect(swaps([...held([1, 2, 3]).slice(0, 2), c, d, flat("Z", 60, { signals: buyOn(20, 9) })])).toEqual([["A", 21, 21]]);
  });

  it("at most one a day", () => {
    const waiting = [..."XYZ"].map((s) => flat(s, 60, { signals: buyOn(20, 9) }));
    expect(swaps([...held([1, 2, 3]), ...waiting])).toEqual([["A", 21, 21]]);
    const twice = [..."XYZ"].map((s) => flat(s, 60, { signals: { 20: { passes: true, strength: 9 }, 21: { passes: true, strength: 9 } } }));
    expect(swaps([...held([1, 2, 3]), ...twice])).toEqual([["A", 21, 21], ["B", 22, 22]]);
  });

  it("does nothing if either stock has no price the next day, or its strength isn't known", () => {
    expect(swaps([...held([1, 2, 3]), flat("Z", 60, { signals: buyOn(20, 9), bars: { 21: null } })])).toEqual([]);
    expect(swaps([...held([1, 2, 3], { 21: null }), flat("Z", 60, { signals: buyOn(20, 9) })])).toEqual([]);
    // A has no price on day 20, so B is the weakest whose strength is known.
    expect(swaps([...held([1, 2, 3], { 20: null }), flat("Z", 60, { signals: buyOn(20, 9) })])).toEqual([["B", 21, 21]]);
  });

  it("a gap past the stop or target that morning is that exit, and the stronger stock is still bought", () => {
    for (const [open, price, outcome] of [[90, 90, "stop"], [110, 106, "target"]] as const) {
      const a = runAccount([...held([1, 2, 3], { 21: { open, high: Math.max(open, 100), low: Math.min(open, 100) } }), flat("Z", 60, { signals: buyOn(20, 9) })], 60, "swap");
      expect(short(a)[0]).toEqual(["A", 1, 21, price, outcome]);
      expect(a.trades.at(-1)).toMatchObject({ symbol: "Z", boughtDay: 21 });
    }
  });
});

describe("the account on random prices", () => {
  const market = (seed: number, stocks = 8, days = 260): Stock[] =>
    madeUpMarket(seed, stocks, days, { rough: true }).stocks.map((s, i) => ({ symbol: `S${i}`, bars: s.bars, signals: s.signals }));

  it("makes exactly the old simulation's trades with one stock and one place", () => {
    let trades = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const [stock] = market(seed, 1, 700), bars = stock.bars as PriceBar[];
      const old = simulateExits(bars, (i) => (stock.signals[i]?.passes ? stock.signals[i]!.atr : null), { stopAtr: 2, targetAtr: 3, maxBars: 20, sameDayStopPct: 200 }, 0)
        .filter((t) => t.entryAt !== null).map((t) => [t.entryAt, t.exitAt, t.entry, t.exit, t.outcome === "pending" ? "held" : t.outcome]);
      const own = runAccount([stock], 700, "sell-at-20", { ...FREE, places: 1 }).trades
        .map((t) => [bars[t.boughtDay].ts.toISOString(), t.soldDay === null ? null : bars[t.soldDay].ts.toISOString(), t.entry, t.exit, t.outcome]);
      expect(own).toEqual(old);
      trades += own.length;
    }
    expect(trades).toBeGreaterThan(300);
  });

  it("keeps every promise: three places, no borrowed money, no day trades, and the money adds up", () => {
    const seen = { swap: 0, time: 0 };
    for (let seed = 1; seed <= 30; seed++) {
      const stocks = market(seed), days = 260;
      for (const v of VERSIONS) {
        const a = runAccount(stocks, days, v);
        expect(a.value).toHaveLength(days);
        const paid = a.trades.reduce((s, t) => s + t.paid, 0), back = a.trades.reduce((s, t) => s + (t.received ?? 0), 0);
        expect(a.cash).toBeCloseTo(1 - paid + back, 10);
        const holding = a.trades.filter((t) => t.soldDay === null)
          .reduce((s, t) => s + ((t.paid * 0.999) / t.entry) * stocks.find((x) => x.symbol === t.symbol)!.bars[days - 1]!.close, 0);
        expect(a.value.at(-1)).toBeCloseTo(a.cash + holding, 10);
        const swapDays = a.trades.filter((t) => t.outcome === "swap").map((t) => t.soldDay);
        expect(new Set(swapDays).size).toBe(swapDays.length);
        for (let d = 0; d < days; d++) {
          const open = a.trades.filter((t) => t.boughtDay <= d && (t.soldDay === null || t.soldDay > d));
          expect(open.length).toBeLessThanOrEqual(3);
          expect(new Set(open.map((t) => t.symbol)).size).toBe(open.length);
          const cash = a.trades.reduce((s, t) => s - (t.boughtDay <= d ? t.paid : 0) + (t.soldDay !== null && t.soldDay <= d ? t.received! : 0), 1);
          expect(cash).toBeGreaterThan(-1e-9);
        }
        for (const t of a.trades) {
          if (t.soldDay === t.boughtDay) expect(t.exit! / t.entry).toBeLessThan(1); // only a severe loss
          if (t.outcome === "time") { expect(v).toBe("sell-at-20"); expect(t.bars).toBe(20); seen.time++; }
          if (t.outcome === "swap") { expect(v).toBe("swap"); expect(t.bars).toBeGreaterThan(20); seen.swap++; }
          if (v === "sell-at-20") expect(t.bars).toBeLessThanOrEqual(20);
        }
      }
    }
    expect(seen.swap).toBeGreaterThan(20);
    expect(seen.time).toBeGreaterThan(50);
  });

  it("never lets a later price change an earlier decision", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 500 }), fc.integer({ min: 80, max: 250 }), fc.constantFrom(...VERSIONS), (seed, cut, v) => {
      const stocks = market(seed), other = market(seed + 1000);
      const changed = stocks.map((s, k) => ({ ...s, bars: s.bars.map((b, d) => (d < cut ? b : other[k].bars[d])), signals: s.signals.map((x, d) => (d < cut ? x : other[k].signals[d])) }));
      const before = (x: Stock[]) => {
        const a = runAccount(x, 260, v);
        return { value: a.value.slice(0, cut), trades: a.trades.filter((t) => t.boughtDay < cut).map((t) => (t.soldDay !== null && t.soldDay < cut ? t : { symbol: t.symbol, boughtDay: t.boughtDay, paid: t.paid })) };
      };
      expect(before(changed)).toEqual(before(stocks));
    }), { numRuns: 60 });
  });

  it("the versions are the same until the first stock reaches day 20", () => {
    for (let seed = 1; seed <= 10; seed++) {
      const [sell, hold, swap] = VERSIONS.map((v) => runAccount(market(seed), 260, v));
      const first = sell.trades.find((t) => t.outcome === "time")?.soldDay ?? 260;
      expect(hold.value.slice(0, first)).toEqual(sell.value.slice(0, first));
      expect(swap.value.slice(0, first)).toEqual(sell.value.slice(0, first));
    }
  });
});

describe("signals", () => {
  it("are trend-v1's own, with the strength Dawn already uses, from earlier days only", () => {
    const bars = walk(3, 160), all = holdSignals(bars);
    expect(all.slice(0, 49).every((s) => s === null)).toBe(true);
    let passing = 0;
    for (let i = 49; i < 160; i++) {
      const s = screen(bars.slice(0, i + 1));
      expect(all[i]).toEqual({ atr: s.indicators.atr14, strength: (bars[i].close - s.indicators.sma50!) / s.indicators.atr14!, passes: s.passed });
      if (s.passed) passing++;
    }
    expect(passing).toBeGreaterThan(5);
    expect(holdSignals(bars.slice(0, 100))).toEqual(all.slice(0, 100));
  });

  it("the made-up markets' quick version gives the same ones", () => {
    let passing = 0;
    for (const s of madeUpMarket(5, 6, 400, { rough: true, uneven: 0.0004 }).stocks) {
      holdSignals(s.bars).forEach((x, i) => {
        const quick = s.signals[i];
        expect(quick === null).toBe(x === null);
        if (!x || !quick) return;
        expect(quick.passes).toBe(x.passes);
        expect(quick.atr).toBeCloseTo(x.atr, 8);
        expect(quick.strength).toBeCloseTo(x.strength, 8);
        if (x.passes) passing++;
      });
    }
    expect(passing).toBeGreaterThan(50);
  });
});

describe("one calendar", () => {
  it("lines stocks up by date, with gaps where one has no price", () => {
    const bars = walk(1, 5, "2024-01-01"), late = walk(2, 3, "2024-01-03");
    const p = prepare([{ symbol: "A", bars: [bars[0], bars[2]] }, { symbol: "B", bars: late }], bars.slice(0, 4), (b) => b.map((x) => ({ atr: x.close, strength: 0, passes: false })));
    expect(p.calendar).toEqual(["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"]);
    expect(p.stocks[0].bars).toEqual([bars[0], null, bars[2], null, null]);
    expect(p.stocks[1].bars).toEqual([null, null, ...late]);
    expect(p.stocks[1].signals.map((s) => s?.atr ?? null)).toEqual([null, null, ...late.map((b) => b.close)]);
  });
});

describe("the random lists", () => {
  it("are different stocks, the same for the same seed, and leave no stock out", () => {
    const counts = new Array(75).fill(0);
    for (let seed = 1; seed <= HOLD_V1.lists; seed++) {
      const list = drawList(75, 30, seed);
      expect(list).toHaveLength(30);
      expect(new Set(list).size).toBe(30);
      expect(list).toEqual([...list].sort((a, b) => a - b));
      expect(drawList(75, 30, seed)).toEqual(list);
      for (const i of list) counts[i]++;
    }
    expect(drawList(75, 30, 1)).not.toEqual(drawList(75, 30, 2));
    // Each stock should be on about 80 of the 200 lists.
    expect(Math.min(...counts)).toBeGreaterThan(50);
    expect(Math.max(...counts)).toBeLessThan(110);
    expect(drawList(3, 3, 1)).toEqual([0, 1, 2]);
  });
});

describe("the pass mark", () => {
  const steady = (r: number, n = 240) => new Array(n).fill(r) as number[];
  const noisy = (r: number, size: number, n = 240) => steady(0, n).map((_, i) => r + (Math.floor(i / 60) % 2 ? size : -size));

  it("is the yearly difference in points, over 60-day blocks", () => {
    const c = compare("hold", noisy(0.0002, 0.0001), steady(0));
    expect(c.difference).toBeCloseTo(0.0002 * 252 * 100, 10);
    expect(c.blocks).toBe(4);
    // Four equal blocks, each 2.52 points from the average: the standard error is 2.52 / sqrt(3).
    expect(c.difference! - c.low!).toBeCloseTo((2.75 * 2.52) / Math.sqrt(3), 8);
    expect(c.high! - c.difference!).toBeCloseTo(c.difference! - c.low!, 10);
    expect(compare("hold", steady(0, 121), steady(0, 121)).blocks).toBe(3);
  });

  it("needs both a gain and a range above zero", () => {
    expect(compare("hold", noisy(0.0002, 0.0001), steady(0))).toMatchObject({ earnedMore: true, aboveZero: true, passes: true });
    expect(compare("hold", noisy(0.0002, 0.0002), steady(0))).toMatchObject({ earnedMore: true, aboveZero: false, passes: false });
    expect(compare("swap", noisy(-0.0002, 0.0001), steady(0))).toMatchObject({ earnedMore: false, aboveZero: false, passes: false });
    expect(compare("swap", steady(0.001), steady(0.001))).toMatchObject({ difference: 0, earnedMore: false, passes: false });
  });

  it("never passes on a missing number, and refuses different days", () => {
    expect(compare("hold", [], [])).toMatchObject({ difference: null, low: null, passes: false });
    expect(compare("hold", steady(0.01, 60), steady(0, 60))).toMatchObject({ blocks: 1, low: null, earnedMore: true, passes: false });
    expect(() => compare("hold", steady(0, 3), steady(0, 4))).toThrow(/same days/);
  });

  it("chooses as the note's table says", () => {
    const pick = (hold: [number | null, boolean], swap: [number | null, boolean]) => {
      const rows = [{ id: "hold" as const, difference: hold[0], passes: hold[1] }, { id: "swap" as const, difference: swap[0], passes: swap[1] }];
      expect(chooseVersion([...rows].reverse())).toBe(chooseVersion(rows));
      return chooseVersion(rows);
    };
    expect(pick([1, true], [2, false])).toBe("hold");
    expect(pick([2, false], [1, true])).toBe("swap");
    expect(pick([1, true], [2, true])).toBe("swap");
    expect(pick([2, true], [1, true])).toBe("hold");
    expect(pick([1, true], [1, true])).toBe("hold");
    expect(pick([1, false], [2, false])).toBeNull();
    expect(pick([null, true], [null, false])).toBeNull();
    expect(chooseVersion([])).toBeNull();
  });

  it("measures daily changes from the first day a buy could happen, and the worst fall from a high", () => {
    expect(dailyReturns([1, 1, 1.1, 0.99], 2).map((x) => +x.toFixed(10))).toEqual([0.1, -0.1]);
    expect(worstDrop([1, 1.2, 0.9, 1.5, 1.2])).toBeCloseTo(-25, 10);
    expect(worstDrop([1, 1.1, 1.2])).toBe(0);
  });
});

describe("the run", () => {
  const symbols = LEARN_V2.slice(0, 32), start = "2024-06-03";
  const series = symbols.map((symbol, i) => ({ symbol, bars: walk(i + 1, 330, start, 0.03, 0.001) })), spy = walk(99, 330, start, 0.012);
  const report = runHoldDesign(series, spy, 12);

  it("refuses the test group, other stocks, repeats, missing prices and too few stocks", () => {
    expect(() => runHoldDesign([...series, { symbol: TEST_V2[0], bars: spy }], spy, 2)).toThrow(new RegExp(`Not in the learn group: ${TEST_V2[0]}`));
    expect(() => runHoldDesign([...series, { symbol: "AAPL", bars: spy }], spy, 2)).toThrow(/Not in the learn group: AAPL/);
    expect(() => runHoldDesign([...series, series[0]], spy, 2)).toThrow(/twice/);
    expect(() => runHoldDesign([...series, { symbol: LEARN_V2[40], bars: [] }], spy, 2)).toThrow(new RegExp(`No stored prices for: ${LEARN_V2[40]}\\..*research:fetch`));
    expect(() => runHoldDesign(series, [], 2)).toThrow(/No stored prices for: SPY/);
    expect(() => runHoldDesign(series.slice(0, 29), spy, 2)).toThrow(/at least 30/);
    expect(() => runHoldDesign(series.map((s) => ({ ...s, bars: s.bars.slice(0, 50) })), spy.slice(0, 50), 2)).toThrow(/Not enough days/);
    for (const n of [0, 1.5, NaN]) expect(() => runHoldDesign(series, spy, n)).toThrow(/Lists/);
    const bad = series.map((s, i) => (i ? s : { ...s, bars: s.bars.map((b, d) => (d === 9 ? { ...b, close: NaN } : b)) }));
    expect(() => runHoldDesign(bad, spy, 2)).toThrow(/Invalid bars/);
  });

  it("gives the same report every time, in any order", () => {
    expect(JSON.stringify(runHoldDesign([...series].reverse(), spy, 12))).toBe(JSON.stringify(report));
  });

  it("uses no price outside the fixed dates", () => {
    const from = "2026-01-05", long = symbols.map((symbol, i) => ({ symbol, bars: walk(i + 1, 300, from) })), bench = walk(99, 300, from);
    const cut = (b: PriceBar[]) => b.filter((x) => x.ts <= new Date(HOLD_V1.through));
    expect(cut(bench).length).toBeLessThan(300);
    const r = runHoldDesign(long, bench, 3);
    expect(r.lastDay).toBe(HOLD_V1.through);
    expect(r).toEqual(runHoldDesign(long.map((s) => ({ ...s, bars: cut(s.bars) })), cut(bench), 3));
    const early = symbols.map((symbol, i) => ({ symbol, bars: walk(i + 1, 300, "2021-06-01") })), earlyBench = walk(99, 300, "2021-06-01");
    const after = (b: PriceBar[]) => b.filter((x) => x.ts >= new Date(HOLD_V1.from));
    expect(runHoldDesign(early, earlyBench, 3)).toEqual(runHoldDesign(early.map((s) => ({ ...s, bars: after(s.bars) })), after(earlyBench), 3));
  });

  it("adds up, and applies the pass mark to its own numbers", () => {
    expect(report.versions.map((v) => v.id)).toEqual([...VERSIONS]);
    expect(report.days).toBe(330 - 50);
    for (const v of report.versions) {
      const trades = Object.values(v.exits).reduce((a, b) => a + b, 0);
      expect(v.tradesPerYear).toBeCloseTo(trades / 12 / (280 / 252), 8);
      expect(v.exits.held).toBeLessThanOrEqual(3 * 12);
      // Each trade costs about 0.2% of a quarter of the account.
      expect(v.costPerYear! / v.tradesPerYear!).toBeGreaterThan(0.04);
      expect(v.costPerYear! / v.tradesPerYear!).toBeLessThan(0.06);
      expect(v.yearly.low!).toBeLessThanOrEqual(v.yearly.mean!);
      expect(v.yearly.high!).toBeGreaterThanOrEqual(v.yearly.mean!);
      expect(v.years.map((y) => y.year)).toEqual(["2024", "2025"]);
    }
    const [sell, hold, swap] = report.versions;
    expect([sell.exits.swap, hold.exits.swap, hold.exits.time, swap.exits.time]).toEqual([0, 0, 0, 0]);
    expect(hold.daysHeld!).toBeGreaterThan(sell.daysHeld!);
    for (const c of report.comparisons) expect(c.passes).toBe(c.difference! > 0 && c.low! > 0);
    expect(report.chosen).toBe(chooseVersion(report.comparisons));
  });

  it("reports the middle list's worst drop, and counts only swaps as swaps", () => {
    const prepared = prepare([...series].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)), spy);
    runVersions(prepared, 12).forEach(({ accounts }, i) => {
      const drops = accounts.map((a) => worstDrop(a.value)).sort((a, b) => a - b), v = report.versions[i];
      expect(v.worstDrop).toBeCloseTo((drops[5] + drops[6]) / 2, 8);
      expect(v.worstDrop!).toBeGreaterThan(drops[0]);
      expect(v.swapsPerYear).toBeCloseTo(accounts.flatMap((a) => a.trades).filter((t) => t.outcome === "swap").length / 12 / (280 / 252), 8);
    });
    expect(report.versions[0].exits.time).toBeGreaterThan(0);
    expect(report.versions[2].swapsPerYear!).toBeGreaterThan(0);
  });

  it("carries SPY's last close over a day it has no price", () => {
    const r = runHoldDesign(series, spy.filter((_, i) => i !== 200 && i !== 329), 2);
    expect(r.spy.yearly).toBeCloseTo(((spy[328].close / spy[49].close) ** (252 / 280) - 1) * 100, 8);
    expect(r.spy.worstDrop).toBeGreaterThan(-60);
  });

  it("measures SPY over the same days", () => {
    const base = spy[49].close, end = spy.at(-1)!.close;
    expect(report.spy.yearly).toBeCloseTo(((end / base) ** (252 / 280) - 1) * 100, 8);
    expect(report.spy.years.reduce((g, y) => g * (1 + y.mean / 100), 1)).toBeCloseTo(end / base, 8);
  });

  it("lets a stock listed late join, and lists one too short to signal", () => {
    const late = (n: number) => runHoldDesign(series.map((s, i) => (i ? s : { ...s, bars: s.bars.slice(-n) })), spy, 2).symbols;
    expect(late(49)).toEqual({ used: [...symbols].sort(), short: [{ symbol: symbols[0], bars: 49 }] });
    expect(late(50).short).toEqual([]);
  });

  it("prints every version and the result, never undefined or NaN", () => {
    const text = formatHold(report);
    for (const s of ["Sell at 20 days", "Hold", "Swap from day 20", "SPY, for reading only"]) expect(text).toContain(`\n${s}\n`);
    expect(text).toMatch(/; cost \d+\.\d\d% a year/);
    expect(text).not.toMatch(/undefined|NaN|null/);
    expect(formatHold({ ...report, chosen: null })).toMatch(/NEITHER passes.*20-day sale comes back/);
    expect(formatHold({ ...report, chosen: "swap" })).toContain("Result: Swap from day 20 passes.");
  });
});

describe("the test stays fixed, and stays research", () => {
  it("uses the live limits and the backtest's cost and day", () => {
    expect(HOLD_V1).toEqual({
      version: "hold-v1-design", from: "2021-12-20", through: "2026-12-18", lists: 200, listSize: CHECK_STOCKS.length,
      places: DEFAULT_LIMITS.maxSymbolsHeld, share: DEFAULT_LIMITS.maxPositionBps / 10_000, sameDayStopPct: DEFAULT_LIMITS.sameDayStopPct,
      costBps: VALIDATION.costBps, day: VALIDATION.maxHoldingBars, warmup: 50, blockDays: 60, z: 2.75,
    });
    expect(Object.isFrozen(HOLD_V1)).toBe(true);
  });

  it("the command loads only the learn group", () => {
    const script = readFileSync("scripts/research-hold.ts", "utf8");
    expect(script).toContain("loadSeries(db, LEARN_V2, now)");
    expect(script).not.toMatch(/TEST_V2|UNIVERSE_V2\b|\bTEST\b/);
  });

  it("no live code reads it", () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
      const p = path.join(dir, f);
      return statSync(p).isDirectory() ? (f === "generated" ? [] : files(p)) : /\.(ts|tsx|mjs)$/.test(f) ? [p] : [];
    });
    const readers = ["src", "worker", "mcp-server", "scripts"].flatMap(files).filter((f) => /hold-v1/.test(readFileSync(f, "utf8"))).map((f) => f.replaceAll("\\", "/"));
    expect(readers.sort()).toEqual(["scripts/research-hold.ts", "src/lib/research/exit-v1.ts", "src/lib/research/format-hold.ts", "src/lib/research/hold-v1.ts"]);
  });
});
