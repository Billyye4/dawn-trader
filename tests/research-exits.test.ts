// The exit test: the same buys, five ways of getting out. All prices are made up.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VALIDATION } from "@/lib/backtest/engine";
import { DEFAULT_LIMITS } from "@/lib/checklist/limits";
import type { PriceBar } from "@/lib/indicators";
import {
  CHALLENGERS, chooseExit, compareExit, difference, dipSignals, EXIT_IDS, EXIT_RULES, EXIT_V1, exitDay, measureExits, openAt, runExitAccount,
  runExitDesign, runExits, type Difference, type ExitId, type ExitOptions, type Reading,
} from "@/lib/research/exit-v1";
import { formatExits } from "@/lib/research/format-exits";
import { HOLD_V1, holdSignals, prepare, runAccount, runHoldDesign, worstDrop, type DaySignal, type Stock } from "@/lib/research/hold-v1";
import { signalsFor } from "@/lib/research/trend-v2";
import { CHECK_STOCKS, LEARN_V2, TEST_V2 } from "@/lib/research/universe";
import { walk } from "./helpers/bars";
import { madeUpMarket, weekdays, type MarketKind } from "./helpers/markets";

const dates = weekdays(200, "2024-01-01");
const MAIN: ExitOptions = { reading: "main", costBps: 0 };
const worse = (price: number) => price * (1 - 0.0025);

/** One day: open, high, low, close. */
type Day = [number, number, number, number];
const bar = ([open, high, low, close]: Day, d = 0): PriceBar => ({ ts: dates[d], open, high, low, close, volume: 1 });
const still = (price: number): Day => [price, price, price, price];

/** Buys at 100 (usual daily move 2) on the first day given, and follows it to its sale: [day sold, price, why]. */
function follow(id: ExitId, days: Day[], reading: Reading = "main") {
  const held = openAt(100, 2, EXIT_RULES[id])!;
  for (const [i, day] of days.entries()) {
    const sold = exitDay(bar(day), held, EXIT_RULES[id], reading);
    if (sold) return [i + 1, +sold.price.toFixed(6), sold.outcome];
  }
  return null;
}

function flat(symbol: string, days: number, change: { signals?: Record<number, Partial<DaySignal>>; bars?: Record<number, Partial<PriceBar> | null> } = {}): Stock {
  const bars: (PriceBar | null)[] = [], signals: (DaySignal | null)[] = [];
  for (let d = 0; d < days; d++) {
    const own = change.bars?.[d];
    bars.push(own === null ? null : { ...bar(still(100), d), ...own });
    signals.push(own === null ? null : { atr: 2, strength: 1, passes: false, ...change.signals?.[d] });
  }
  return { symbol, bars, signals };
}
const buyOn = (d: number, strength = 1) => ({ [d]: { passes: true, strength } });
const market = (seed: number, stocks = 8, days = 260): Stock[] =>
  madeUpMarket(seed, stocks, days, { rough: true, smooth: true }).stocks.map((s, i) => ({ symbol: `S${i}`, bars: s.bars, signals: s.signals }));

describe("your trailing stop", () => {
  it("is set once the stock has been up 10%, and not a cent earlier", () => {
    expect(follow("yours", [still(100), [109, 110, 109, 109], [109, 109, 104, 106]])).toEqual([3, 104.5, "trail"]); // 5% under 110
    expect(follow("yours", [still(100), [109, 109.99, 109, 109], [109, 109, 104, 106]])).toBeNull();
  });

  it("stays 5% under the highest price, and never moves down", () => {
    expect(follow("yours", [still(100), [118, 120, 117, 119], [118, 118, 115, 116], [116, 116, 114.01, 115], [115, 115, 114, 114.5]])).toEqual([5, 114, "trail"]);
  });

  it("sells at the open when the price gaps below it", () => {
    expect(follow("yours", [still(100), [118, 120, 117, 119], [101, 103, 99, 102]])).toEqual([3, 101, "trail"]);
  });

  it("without a loss limit never sells at a loss before day 63", () => {
    expect(follow("yours", [still(100), ...Array.from({ length: 60 }, () => still(30))])).toBeNull();
  });

  it("with the limit sells at a 10% loss, or at the open below it", () => {
    expect(follow("yours+limit", [still(100), [95, 95, 90.01, 94]])).toBeNull();
    expect(follow("yours+limit", [still(100), [95, 95, 90, 94]])).toEqual([2, 90, "stop"]);
    expect(follow("yours+limit", [still(100), [80, 85, 79, 84]])).toEqual([2, 80, "stop"]);
  });

  it("the limit changes nothing once the trailing stop is set", () => {
    const days: Day[] = [still(100), [109, 112, 109, 111], [110, 110, 80, 85]];
    expect(follow("yours+limit", days)).toEqual([3, 106.4, "trail"]);
    expect(follow("yours", days)).toEqual(follow("yours+limit", days));
  });
});

describe("the 10% trailing stop from the start", () => {
  it("is a 10% loss limit until the stock rises, then follows it", () => {
    expect(follow("trail-10", [still(100), [95, 95, 90, 94]])).toEqual([2, 90, "trail"]);
    expect(follow("trail-10", [still(100), [103, 104, 103, 104], [100, 100, 93.6, 95]])).toEqual([3, 93.6, "trail"]);
  });

  it("counts the day of purchase's high", () => {
    expect(follow("trail-10", [[100, 105, 100, 104], [100, 100, 94.5, 96]])).toEqual([2, 94.5, "trail"]);
  });
});

describe("Dawn's exits and holding", () => {
  it("stops at 96, targets 106, and sells at day 20's close", () => {
    expect(follow("dawn", [still(100), [100, 100, 96, 97]])).toEqual([2, 96, "stop"]);
    expect(follow("dawn", [still(100), [100, 106, 100, 104]])).toEqual([2, 106, "target"]);
    expect(follow("dawn", [still(100), [100, 107, 95, 104]])).toEqual([2, 96, "stop"]); // both on one day: the stop
    expect(follow("dawn", [...Array.from({ length: 19 }, () => still(100)), [100, 102, 99, 101]])).toEqual([20, 101, "time"]);
  });

  it("gets the better price when it opens past the target, as a real limit order would", () => {
    expect(follow("dawn", [still(100), [110, 112, 105, 111]])).toEqual([2, 110, "target"]);
  });

  it("sells everything else at day 63's close", () => {
    const wait = (n: number) => Array.from({ length: n }, () => still(100));
    for (const id of EXIT_IDS.filter((x) => x !== "dawn")) {
      expect(follow(id, wait(62))).toBeNull();
      expect(follow(id, [...wait(62), [100, 101, 99, 100.5]])).toEqual([63, 100.5, "time"]);
    }
    expect(follow("hold-63", [still(100), still(1), still(900)])).toBeNull();
  });
});

describe("the day of purchase", () => {
  it("sells only on twice the usual loss, whatever the high did", () => {
    expect(follow("dawn", [[100, 120, 92.01, 95]])).toBeNull();
    expect(follow("dawn", [[100, 100, 92, 95]])).toEqual([1, 92, "stop"]);
    for (const id of ["yours+limit", "trail-10"] as const) {
      expect(follow(id, [[100, 130, 80.01, 85]])).toBeNull();
      expect(follow(id, [[100, 100, 80, 85]])).toEqual([1, 80, "stop"]);
    }
    expect(follow("yours", [[100, 130, 1, 2]])).toBeNull();
  });

  it("sells the next morning if it closed under a trailing stop set that day", () => {
    for (const reading of ["main", "strict"] as const) {
      expect(follow("yours", [[100, 120, 100, 105], [104, 125, 103, 124]], reading)).toEqual([2, reading === "main" ? 104 : 103.74, "trail"]);
    }
  });
});

describe("a high and a low on the same day", () => {
  // The high of 116 puts the stop at 110.20, and the low went under it. Which came first isn't known.
  const unknown: Day[] = [still(100), [110, 116, 109, 114]];

  it("the main reading keeps the stock, with the stop raised for the next day", () => {
    expect(follow("yours", unknown)).toBeNull();
    expect(follow("yours", [...unknown, [112, 112, 110.1, 111]])).toEqual([3, 110.2, "trail"]);
  });

  it("the main reading sells when the close proves the stop was hit", () => {
    expect(follow("yours", [still(100), [110, 116, 109, 110.19]])).toEqual([2, 110.2, "trail"]);
    expect(follow("yours", [still(100), [110, 116, 109, 110.21]])).toBeNull();
  });

  it("the strict reading sells, 0.25% lower", () => {
    expect(follow("yours", unknown, "strict")).toEqual([2, +worse(110.2).toFixed(6), "trail"]);
    expect(follow("yours", [still(100), [112, 116, 110.21, 114]], "strict")).toBeNull();
    expect(follow("yours", [still(100), [118, 120, 114, 119]], "strict")).toEqual([2, +worse(114).toFixed(6), "trail"]); // touching it is enough
  });

  it("the strict price is worse at every stop, but not at a target or the last day", () => {
    expect(follow("dawn", [still(100), [100, 100, 96, 97]], "strict")).toEqual([2, worse(96), "stop"]);
    expect(follow("dawn", [still(100), [90, 91, 89, 90]], "strict")).toEqual([2, worse(90), "stop"]);
    expect(follow("dawn", [still(100), [100, 106, 100, 104]], "strict")).toEqual([2, 106, "target"]);
    expect(follow("dawn", Array.from({ length: 20 }, () => still(100)), "strict")).toEqual([20, 100, "time"]);
  });
});

describe("the account", () => {
  const short = (a: ReturnType<typeof runExitAccount>) => a.trades.map((t) => [t.symbol, t.boughtDay, t.soldDay, t.exit, t.outcome]);

  it("buys the strongest three at the next open, and skips one with no price or no room for a stop", () => {
    const stocks = [1, 3, 2, 5].map((s, i) => flat("ABCD"[i], 10, { signals: buyOn(0, s) }));
    expect(short(runExitAccount(stocks, 10, EXIT_RULES.yours, MAIN)).map((t) => t.slice(0, 2))).toEqual([["D", 1], ["B", 1], ["C", 1]]);
    const tied = [..."DBCA"].map((s) => flat(s, 10, { signals: buyOn(0) }));
    expect(runExitAccount(tied, 10, EXIT_RULES.yours, MAIN).trades.map((t) => t.symbol)).toEqual(["A", "B", "C"]);
    for (const id of EXIT_IDS) {
      expect(runExitAccount([flat("A", 10, { signals: buyOn(0), bars: { 1: null } })], 10, EXIT_RULES[id], MAIN).trades).toEqual([]);
      expect(runExitAccount([flat("A", 10, { signals: { 0: { passes: true, atr: 50 } } })], 10, EXIT_RULES[id], MAIN).trades).toEqual([]);
    }
  });

  it("counts only days with a price, and leaves a stock it can't sell yet as held", () => {
    const s = flat("A", 40, { signals: buyOn(0), bars: { 5: null, 6: null } });
    expect(short(runExitAccount([s], 40, EXIT_RULES.dawn, MAIN))).toEqual([["A", 1, 22, 100, "time"]]);
    expect(runExitAccount([s], 40, EXIT_RULES.yours, MAIN).trades[0]).toMatchObject({ soldDay: null, exit: null, outcome: "held", days: 37 });
  });

  it("doesn't buy back on the day of the sale, but can the day after", () => {
    const always = Object.fromEntries(Array.from({ length: 30 }, (_, d) => [d, { passes: true }]));
    const a = runExitAccount([flat("A", 30, { signals: always, bars: { 4: { low: 90 } } })], 30, EXIT_RULES["yours+limit"], MAIN);
    expect(a.trades.map((t) => [t.boughtDay, t.soldDay])).toEqual([[1, 4], [6, null]]);
  });

  it("puts a quarter in each stock, takes half the cost each side, and records what was invested", () => {
    const a = runExitAccount([flat("A", 30, { signals: buyOn(0), bars: { 5: { high: 106 } } })], 30, EXIT_RULES.dawn, { reading: "main", costBps: 20 });
    expect(a.value.at(-1)).toBeCloseTo(0.75 + 0.25 * 0.999 * 1.06 * 0.999, 12);
    expect(a.costs).toBeCloseTo(0.25 * 0.001 + (0.25 * 0.999 * 1.06 * 0.001) / a.value[4], 12);
    expect(a.invested[0]).toBe(0);
    expect(a.invested[1]).toBeCloseTo((0.25 * 0.999) / (0.75 + 0.25 * 0.999), 12);
    expect(a.invested[5]).toBeCloseTo(0, 12);
    expect(a.trades[0]).toMatchObject({ high: 100, jumpy: 0.02, days: 5 });
  });

  it("with Dawn's exits makes exactly the hold test's trades, apart from the better price past a target", () => {
    let trades = 0, gaps = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const stocks = market(seed), old = runAccount(stocks, 260, "sell-at-20").trades;
      const own = runExitAccount(stocks, 260, EXIT_RULES.dawn, { reading: "main", costBps: 20 }).trades;
      expect(own.map((t) => [t.symbol, t.boughtDay, t.soldDay, t.entry, t.outcome, t.days])).toEqual(old.map((t) => [t.symbol, t.boughtDay, t.soldDay, t.entry, t.outcome, t.bars]));
      own.forEach((t, i) => {
        const open = t.soldDay === null ? 0 : stocks.find((s) => s.symbol === t.symbol)!.bars[t.soldDay]!.open;
        if (t.outcome === "target" && open > old[i].exit!) { expect(t.exit).toBe(open); gaps++; } else expect(t.exit).toBe(old[i].exit);
      });
      trades += own.length;
    }
    expect(trades).toBeGreaterThan(500);
    expect(gaps).toBeGreaterThan(5);
  });

  it("keeps every promise on random prices, and the money adds up", () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 20; seed++) {
      const stocks = market(seed);
      for (const id of EXIT_IDS) for (const reading of ["main", "strict"] as const) {
        const rule = EXIT_RULES[id], a = runExitAccount(stocks, 260, rule, { reading, costBps: 20 });
        // Rebuild the account from its trades alone.
        let cash = 1, before = 1;
        const units = new Map<object, number>(), last = new Map<string, number>();
        for (let d = 0; d < 260; d++) {
          for (const t of a.trades.filter((x) => x.boughtDay === d)) { const paid = Math.min(cash, 0.25 * before); units.set(t, (paid * 0.999) / t.entry); cash -= paid; }
          for (const t of a.trades.filter((x) => x.soldDay === d)) cash += units.get(t)! * t.exit! * 0.999;
          for (const s of stocks) if (s.bars[d]) last.set(s.symbol, s.bars[d]!.close);
          const open = a.trades.filter((t) => t.boughtDay <= d && (t.soldDay === null || t.soldDay > d));
          before = cash + open.reduce((sum, t) => sum + units.get(t)! * last.get(t.symbol)!, 0);
          if (Math.abs(a.value[d] - before) > 1e-9) expect(a.value[d]).toBeCloseTo(before, 9);
          expect(cash).toBeGreaterThan(-1e-9);
          expect(open.length).toBeLessThanOrEqual(3);
          expect(new Set(open.map((t) => t.symbol)).size).toBe(open.length);
        }
        expect(a.cash).toBeCloseTo(cash, 9);
        for (const t of a.trades) {
          seen[`${id} ${t.outcome}`] = (seen[`${id} ${t.outcome}`] ?? 0) + 1;
          expect(t.days).toBeLessThanOrEqual(rule.maxDays);
          if (t.outcome === "time") expect(t.days).toBe(rule.maxDays);
          if (t.soldDay === t.boughtDay) expect(t.exit! / t.entry).toBeLessThan(0.95);
          if (id === "yours" && t.outcome === "trail") expect(t.high / t.entry).toBeGreaterThanOrEqual(1.1 - 1e-9);
        }
      }
    }
    for (const kind of ["dawn stop", "dawn target", "dawn time", "yours trail", "yours time", "yours+limit stop", "yours+limit trail", "trail-10 trail", "hold-63 time"]) expect(seen[kind], kind).toBeGreaterThan(10);
    expect(Object.keys(seen).filter((k) => /^(yours|hold-63) stop|^hold-63 trail|^trail-10 target/.test(k))).toEqual([]);
  });

  it("never lets a later price change an earlier decision", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 500 }), fc.integer({ min: 80, max: 250 }), fc.constantFrom(...EXIT_IDS), fc.constantFrom<Reading>("main", "strict"), (seed, cut, id, reading) => {
      const stocks = market(seed), other = market(seed + 1000);
      const changed = stocks.map((s, k) => ({ ...s, bars: s.bars.map((b, d) => (d < cut ? b : other[k].bars[d])), signals: s.signals.map((x, d) => (d < cut ? x : other[k].signals[d])) }));
      const before = (x: Stock[]) => {
        const a = runExitAccount(x, 260, EXIT_RULES[id], { reading, costBps: 20 });
        return { value: a.value.slice(0, cut), trades: a.trades.filter((t) => t.boughtDay < cut).map((t) => (t.soldDay !== null && t.soldDay < cut ? t : [t.symbol, t.boughtDay])) };
      };
      expect(before(changed)).toEqual(before(stocks));
    }), { numRuns: 60 });
  });

  it("the strict reading never sells later than the main one", () => {
    let earlier = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const bars = market(seed, 1, 120)[0].bars as PriceBar[];
      for (const id of EXIT_IDS) {
        const day = (reading: Reading) => {
          const held = openAt(bars[50].open, 2, EXIT_RULES[id])!;
          for (let d = 50; d < 113; d++) if (exitDay(bars[d], held, EXIT_RULES[id], reading)) return d;
          return Infinity;
        };
        expect(day("strict")).toBeLessThanOrEqual(day("main"));
        if (day("strict") < day("main")) earlier++;
      }
    }
    expect(earlier).toBeGreaterThan(20);
  });
});

describe("the pass mark", () => {
  const steady = (r: number, n = 240) => new Array(n).fill(r) as number[];
  const d = (low: number | null, mid: number | null = low === null ? null : low + 5): Difference => ({ difference: mid, low, high: mid, blocks: 20 });

  it("measures the yearly difference in points, over 60-day blocks, 2.25 errors wide", () => {
    const c = difference(steady(0).map((_, i) => 0.0002 + (Math.floor(i / 60) % 2 ? 0.0001 : -0.0001)), steady(0));
    expect(c.difference).toBeCloseTo(5.04, 10);
    expect(c.blocks).toBe(4);
    expect(c.difference! - c.low!).toBeCloseTo((2.25 * 2.52) / Math.sqrt(3), 8);
    expect(c.high! - c.difference!).toBeCloseTo(c.difference! - c.low!, 10);
    expect(difference(steady(0.001), steady(0.002)).difference).toBeCloseTo(-25.2, 8);
    expect(() => difference([1], [1, 2])).toThrow(/same days/);
  });

  it("passes only when the low end is more than 3 points ahead in the main reading", () => {
    expect(compareExit("yours", d(3.01), d(3.01)).passes).toBe(true);
    expect(compareExit("yours", d(3), d(9)).passes).toBe(false);
    expect(compareExit("yours", d(0.5, 20), d(9)).passes).toBe(false);
    expect(compareExit("yours", d(-1), d(9)).passes).toBe(false);
  });

  it("the strict reading warns but doesn't decide", () => {
    expect(compareExit("yours", d(4), d(-9))).toMatchObject({ passes: true, strictAgrees: false });
    expect(compareExit("yours", d(4), d(0))).toMatchObject({ passes: true, strictAgrees: false });
    expect(compareExit("yours", d(4), d(0.01))).toMatchObject({ passes: true, strictAgrees: true });
    expect(compareExit("yours", d(1), d(4))).toMatchObject({ passes: false, strictAgrees: true });
  });

  it("never passes on a missing number", () => {
    expect(compareExit("yours", d(null), d(9)).passes).toBe(false);
    expect(compareExit("yours", d(null, 9), d(null, 9))).toMatchObject({ passes: false, strictAgrees: false });
    expect(compareExit("yours", difference([], []), difference([], [])).passes).toBe(false);
    expect(compareExit("yours", difference(steady(0.01, 60), steady(0, 60)), d(9)).passes).toBe(false); // one block has no range
  });

  it("chooses the largest gain that passes, whatever the order, and an exact tie by the fixed order", () => {
    const pick = (...gains: [number, boolean][]) => {
      const rows = gains.map(([gain, passes], i) => ({ ...compareExit(CHALLENGERS[i], d(0, gain), d(0)), passes }));
      expect(chooseExit([...rows].reverse())).toBe(chooseExit(rows));
      return chooseExit(rows);
    };
    expect(pick([9, false], [5, true], [7, true])).toBe("trail-10");
    expect(pick([9, true], [5, true], [7, true])).toBe("yours");
    expect(pick([9, false], [7, true], [7, true])).toBe("yours+limit");
    expect(pick([9, false], [9, false], [9, false])).toBeNull();
    expect(chooseExit([])).toBeNull();
  });
});

describe("buying dips", () => {
  it("keeps the daily move and strength, but passes only on trend-v2's dip", () => {
    const bars = walk(4, 600, "2021-01-04", 0.03, 0.001), spy = walk(9, 600), dips = signalsFor(bars, spy), own = dipSignals(bars, spy), base = holdSignals(bars);
    let passing = 0;
    own.forEach((s, i) => {
      if (base[i] === null) return expect(s).toBeNull();
      expect(s).toEqual({ ...base[i], passes: dips[i]?.ideas.dip ?? false });
      if (s!.passes) passing++;
    });
    expect(passing).toBeGreaterThan(5);
    expect(own.slice(0, 200).some((s) => s?.passes)).toBe(false);
  });
});

describe("what the report counts", () => {
  /** 30 stocks, of which only the first ever trades. */
  const only = (first: Stock) => ({
    calendar: dates.slice(0, first.bars.length).map((x) => x.toISOString().slice(0, 10)),
    stocks: [first, ...Array.from({ length: 29 }, (_, i) => flat(`Z${i}`, first.bars.length))],
  });
  const of = (p: ReturnType<typeof only>, id: ExitId) => measureExits(p, 2, "strongest", 50).exits.find((e) => e.id === id)!;
  const rise = { 60: { open: 118, high: 120, low: 117, close: 119 }, 61: { open: 110, high: 110, low: 109, close: 109 } };

  it("counts a trade once, however many accounts made it", () => {
    const e = of(only(flat("A", 100, { signals: buyOn(55), bars: { 58: { low: 85, open: 85, close: 85 } } })), "yours+limit");
    expect(e.trades).toMatchObject({ sold: 1, largeLosses: 100, ended: { stop: 1, trail: 0, held: 0 } });
    expect(e.trades.all.recovered).toBeNull(); // the limit sold it, not the trailing stop
    expect(e.trades.worst).toBeCloseTo(-15, 10);
    expect(e.trades.all.result).toBeCloseTo(-15, 10); // before cost
    expect(e.tradesPerYear).toBeCloseTo(252 / 50, 10);
    expect(e.daysHeld).toBe(3);
  });

  it("counts the same stock again when it's bought again, and calls only a loss over 12% large", () => {
    const signals = { ...buyOn(51), ...buyOn(60), ...buyOn(70) };
    const e = of(only(flat("A", 100, { signals, bars: { 54: { low: 85, open: 85, close: 85 }, 63: { low: 88, open: 88 }, 73: { low: 90 } } })), "yours+limit");
    expect(e.trades.sold).toBe(3);
    expect(e.trades.largeLosses).toBeCloseTo(100 / 3, 10);
    expect([e.trades.worst, e.trades.all.result].map((x) => +x!.toFixed(8))).toEqual([-15, +(-37 / 3).toFixed(8)]);
  });

  it("notices a new high within 21 days of a trailing-stop sale, not on the day itself or later", () => {
    const later = (day: number, high: number) => of(only(flat("A", 100, { signals: buyOn(55), bars: { ...rise, [day]: { ...rise[61], high } } })), "yours").trades.all.recovered;
    expect(later(62, 120.01)).toBe(100);
    expect(later(82, 120.01)).toBe(100);
    expect(later(83, 120.01)).toBe(0);
    expect(later(62, 120)).toBe(0);
    expect(later(61, 125)).toBe(0);
    // Too close to the end to know.
    expect(of(only(flat("A", 82, { signals: buyOn(55), bars: rise })), "yours").trades.all.recovered).toBeNull();
    expect(of(only(flat("A", 83, { signals: buyOn(55), bars: rise })), "yours").trades.all.recovered).toBe(0);
  });

  it("splits calm from jumpy stocks at the middle of Dawn's trades", () => {
    const p = only(flat("A", 100, { signals: { 55: { passes: true, atr: 1 } } }));
    p.stocks[1] = flat("B", 100, { signals: { 55: { passes: true, atr: 4 } } });
    const e = of(p, "dawn");
    expect([e.trades.all.trades, e.trades.calm.trades, e.trades.jumpy.trades]).toEqual([2, 1, 1]);
    p.stocks[0] = flat("A", 100, { signals: { 55: { passes: true, atr: 1 } }, bars: { 58: { high: 103 } } });
    const up = of(p, "dawn").trades;
    expect([up.calm.result, up.jumpy.result].map((x) => +x!.toFixed(8))).toEqual([3, 0]);
  });
});

describe("the run", () => {
  const symbols = LEARN_V2.slice(0, 32), jumpy: MarketKind = { rough: true, uneven: 0.0004, smooth: true };
  const from = (seed: number, kind: MarketKind) => madeUpMarket(seed, 32, 420, kind).stocks.map((s, i) => ({ symbol: symbols[i], bars: s.bars }));
  const series = from(31, jumpy), spy = walk(99, 420, "2021-12-20", 0.012);
  const report = runExitDesign(series, spy, 6);

  it("refuses the test group, other stocks, repeats, missing prices and too few stocks", () => {
    expect(() => runExitDesign([...series, { symbol: TEST_V2[0], bars: spy }], spy, 2)).toThrow(new RegExp(`Not in the learn group: ${TEST_V2[0]}`));
    expect(() => runExitDesign([...series, { symbol: "AAPL", bars: spy }], spy, 2)).toThrow(/Not in the learn group: AAPL/);
    expect(() => runExitDesign([...series, series[0]], spy, 2)).toThrow(/twice/);
    expect(() => runExitDesign([...series, { symbol: LEARN_V2[40], bars: [] }], spy, 2)).toThrow(new RegExp(`No stored prices for: ${LEARN_V2[40]}\\..*research:fetch`));
    expect(() => runExitDesign(series, [], 2)).toThrow(/No stored prices for: SPY/);
    expect(() => runExitDesign(series.slice(0, 29), spy, 2)).toThrow(/at least 30/);
    expect(() => runExitDesign(series.map((s) => ({ ...s, bars: s.bars.slice(0, 50) })), spy.slice(0, 50), 2)).toThrow(/Not enough days/);
    for (const n of [0, 1.5, NaN]) expect(() => runExitDesign(series, spy, n)).toThrow(/Lists/);
    const bad = series.map((s, i) => (i ? s : { ...s, bars: s.bars.map((b, d) => (d === 9 ? { ...b, close: NaN } : b)) }));
    expect(() => runExitDesign(bad, spy, 2)).toThrow(/Invalid bars/);
  });

  it("gives the same report every time, in any order", () => {
    expect(JSON.stringify(runExitDesign([...series].reverse(), spy, 6))).toBe(JSON.stringify(report));
  });

  it("uses no price outside the fixed dates", () => {
    const inside = (b: PriceBar[]) => b.filter((x) => x.ts >= new Date(EXIT_V1.from) && x.ts <= new Date(EXIT_V1.through));
    for (const from of ["2021-08-02", "2026-06-01"]) {
      const long = symbols.map((symbol, i) => ({ symbol, bars: walk(i + 1, 200, from) })), bench = walk(99, 200, from);
      expect(inside(bench).length).toBeLessThan(200);
      expect(runExitDesign(long, bench, 2)).toEqual(runExitDesign(long.map((s) => ({ ...s, bars: inside(s.bars) })), inside(bench), 2));
    }
  });

  it("agrees with the hold test on SPY, and nearly on Dawn's exits", () => {
    const hold = runHoldDesign(series, spy, 6), dawn = report.strongest.exits[0], old = hold.versions[0];
    expect(report.spy.yearly).toBeCloseTo(hold.spy.yearly!, 10);
    expect(report.spy.worstDrop).toBeCloseTo(hold.spy.worstDrop, 10);
    report.spy.years.forEach((y, i) => expect(y.mean).toBeCloseTo(hold.spy.years[i].mean, 10));
    expect([report.strongest.firstDay, report.lastDay, report.strongest.days]).toEqual([hold.firstDay, hold.lastDay, hold.days]);
    expect(dawn.tradesPerYear).toBeCloseTo(old.tradesPerYear!, 10);
    expect(dawn.daysHeld).toBeCloseTo(old.daysHeld!, 10);
    expect(dawn.yearly.mean!).toBeGreaterThanOrEqual(old.yearly.mean!); // the better price past a target
    expect(dawn.yearly.mean! - old.yearly.mean!).toBeLessThan(5);
    expect(dawn.years.map((y) => y.year)).toEqual(old.years.map((y) => y.year));
  });

  it("carries SPY's last close over a missing day", () => {
    const gap = spy.filter((_, i) => i !== 200 && i !== 419), r = runExitDesign(series, gap, 2);
    expect(r.spy.yearly).toBeCloseTo(((spy[418].close / spy[49].close) ** (252 / 370) - 1) * 100, 8);
  });

  it("adds up, and takes its verdict from the strongest buys' main reading", () => {
    for (const b of [report.strongest, report.dips!]) {
      expect(b.exits.map((e) => e.id)).toEqual([...EXIT_IDS]);
      for (const e of b.exits) {
        expect(e.trades.sold + e.trades.ended.held).toBe(Object.values(e.trades.ended).reduce((x, y) => x + y, 0));
        expect(e.trades.calm.trades + e.trades.jumpy.trades).toBe(e.trades.all.trades);
        expect(e.beforeCost!).toBeGreaterThan(e.yearly.mean!);
        expect(e.invested).toBeGreaterThan(5);
        expect(e.invested).toBeLessThan(90);
      }
      for (const c of b.comparisons) expect(c.passes).toBe(c.main.low! > 3);
    }
    expect(report.strongest.days).toBe(370);
    expect(report.dips!.days).toBe(420 - 253);
    expect(report.dips!.exits[0].tradesPerYear).not.toBe(report.strongest.exits[0].tradesPerYear);
    expect(report.chosen).toBe(chooseExit(report.strongest.comparisons));
  });

  it("the comparisons are each exit's average daily return against Dawn's", () => {
    const p = prepare([...series].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)), spy);
    for (const reading of ["main", "strict"] as const) {
      const runs = runExits(p, 6, { reading, costBps: 20 });
      for (const c of report.strongest.comparisons) expect(c[reading]).toEqual(difference(runs.get(c.id)!.average, runs.get("dawn")!.average));
      if (reading === "main") expect(report.strongest.limitAdds).toEqual(difference(runs.get("yours+limit")!.average, runs.get("yours")!.average));
    }
  });

  it("every number in the report can be worked out again from the accounts", () => {
    const sorted = [...series].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)), average = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    for (const [b, p, warmup] of [[report.strongest, prepare(sorted, spy), 50], [report.dips!, prepare(sorted, spy, (bars) => dipSignals(bars, spy)), 253]] as const) {
      const years = p.calendar.slice(warmup).map((x) => x.slice(0, 4)), days = years.length;
      const run = (reading: Reading, costBps: number) => runExits(p, 6, { reading, costBps }, warmup);
      const [main, strict, free] = [run("main", 20), run("strict", 20), run("main", 0)];
      const growth = (r: typeof main, id: ExitId) => r.get(id)!.accounts.map((a) => ((a.value.at(-1)! / a.value[warmup - 1]) ** (252 / days) - 1) * 100);
      expect(b.limitAdds.difference).toBeCloseTo(average(main.get("yours+limit")!.average.map((r, i) => r - main.get("yours")!.average[i])) * 25_200, 8);
      expect(Math.abs(b.limitAdds.difference!)).toBeGreaterThan(0.01);
      for (const e of b.exits) {
        const { accounts } = main.get(e.id)!, own = growth(main, e.id).sort((x, y) => x - y);
        const close = (actual: number | null, expected: number) => expect(actual).toBeCloseTo(expected, 7);
        close(e.yearly.mean, average(own));
        close(e.yearly.low, own[0] + 0.25 * (own[1] - own[0]));
        close(e.yearly.high, own[5] - 0.25 * (own[5] - own[4]));
        close(e.beforeCost, average(growth(free, e.id)));
        close(e.strict, average(growth(strict, e.id)));
        const drops = accounts.map((a) => worstDrop(a.value)).sort((x, y) => x - y);
        close(e.worstDrop, (drops[2] + drops[3]) / 2);
        close(e.invested, average(accounts.map((a) => average(a.invested.slice(warmup)))) * 100);
        for (const y of e.years) close(y.mean, average(accounts.map((a) => {
          const at = p.calendar.flatMap((x, i) => (i >= warmup && x.startsWith(y.year) ? [i] : []));
          return (a.value[at.at(-1)!] / a.value[at[0] - 1] - 1) * 100;
        })));
        const results = new Map(accounts.flatMap((a) => a.trades).filter((t) => t.exit !== null).map((t) => [t.symbol + t.boughtDay, (t.exit! / t.entry - 1) * 100]));
        expect(e.trades.sold).toBe(results.size);
        close(e.trades.worst, Math.min(...results.values()));
        close(e.trades.largeLosses, average([...results.values()].map((r) => (r < -12 ? 100 : 0))));
      }
    }
  });

  it("names the exit that passes, when one does", () => {
    const r = runExitDesign(from(32, { ...jumpy, strengthPays: 0.006 }), spy, 4);
    expect(r.strongest.comparisons.some((c) => c.passes)).toBe(true);
    expect(r.chosen).toBe(chooseExit(r.strongest.comparisons));
    expect(r.chosen).not.toBeNull();
    expect(formatExits(r)).toMatch(/Result: .* passes\./);
  });

  it("leaves dips out when there isn't a year of prices first, and lists a stock too short to signal", () => {
    const cut = (n: number) => runExitDesign(series.map((s, i) => ({ ...s, bars: i ? s.bars.slice(0, n) : s.bars.slice(n - 49, n) })), spy.slice(0, n), 2);
    expect(cut(253).dips).toBeNull();
    expect(cut(254).dips!.days).toBe(1);
    expect(cut(253).symbols.short).toEqual([{ symbol: symbols[0], bars: 49 }]);
    expect(formatExits(cut(253))).toContain("not enough days");
  });

  it("prints every exit and the result, never undefined or NaN", () => {
    const text = formatExits(report), passed = (strictAgrees: boolean) => formatExits({ ...report, chosen: "trail-10",
      strongest: { ...report.strongest, comparisons: report.strongest.comparisons.map((c) => ({ ...c, strictAgrees })) } });
    expect(text.match(/Dawn's stop and target, sold by day 20/g)).toHaveLength(2);
    expect(text.match(/above \+3: (yes|no)/g)).toHaveLength(3); // only where it decides
    expect(text).not.toMatch(/undefined|NaN|null/);
    const c = report.strongest.comparisons[0], e = report.strongest.exits[1], two = (x: number | null) => (x! >= 0 ? "+" : "") + x!.toFixed(2);
    expect(text).toContain(`main ${two(c.main.difference)}, range ${two(c.main.low)} to ${two(c.main.high)}`);
    expect(text).toContain(`strict ${two(c.strict.difference)}, range ${two(c.strict.low)} to ${two(c.strict.high)}`);
    expect(text).toContain(`worst trade ${two(e.trades.worst)}%; lost over 12%: ${e.trades.largeLosses!.toFixed(1)}% of ${e.trades.sold} trades`);
    expect(formatExits({ ...report, chosen: null })).toMatch(/NONE passes.*20-day sale comes back/);
    expect(passed(true)).toMatch(/Result: A 10% trailing stop from the start passes\.$/);
    expect(passed(false)).toMatch(/passes\. WARNING: .*strict/);
  });
});

describe("the test stays fixed, and stays research", () => {
  it("uses the live limits, the backtest's cost and the hold test's setup", () => {
    const { version, z, day, ...shared } = HOLD_V1;
    expect([version, z, day]).toEqual(["hold-v1-design", 2.75, 20]);
    expect(EXIT_V1).toEqual({ ...shared, version: "exit-v1-design", z: 2.25, headStart: 3, strictBps: 25, largeLoss: 0.12, recoverDays: 21 });
    expect([EXIT_V1.places, EXIT_V1.share, EXIT_V1.sameDayStopPct, EXIT_V1.costBps, EXIT_V1.listSize])
      .toEqual([DEFAULT_LIMITS.maxSymbolsHeld, DEFAULT_LIMITS.maxPositionBps / 10_000, DEFAULT_LIMITS.sameDayStopPct, VALIDATION.costBps, CHECK_STOCKS.length]);
    expect(EXIT_RULES).toEqual({
      dawn: { dawn: true, maxDays: VALIDATION.maxHoldingBars }, yours: { trail: 0.05, setAt: 0.1, maxDays: 63 },
      "yours+limit": { trail: 0.05, setAt: 0.1, limit: 0.1, maxDays: 63 }, "trail-10": { trail: 0.1, setAt: 0, maxDays: 63 }, "hold-63": { maxDays: 63 },
    });
    expect(CHALLENGERS).toEqual(["yours", "yours+limit", "trail-10"]);
    for (const o of [EXIT_V1, EXIT_RULES, ...Object.values(EXIT_RULES), CHALLENGERS, EXIT_IDS]) expect(Object.isFrozen(o)).toBe(true);
  });

  it("the command loads only the learn group", () => {
    const script = readFileSync("scripts/research-exits.ts", "utf8");
    expect(script).toContain("loadSeries(db, LEARN_V2, now)");
    expect(script).not.toMatch(/TEST_V2|UNIVERSE_V2\b|\bTEST\b/);
  });

  it("no live code reads it", () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
      const p = path.join(dir, f);
      return statSync(p).isDirectory() ? (f === "generated" ? [] : files(p)) : /\.(ts|tsx|mjs)$/.test(f) ? [p] : [];
    });
    const readers = ["src", "worker", "mcp-server", "scripts"].flatMap(files).filter((f) => /exit-v1/.test(readFileSync(f, "utf8"))).map((f) => f.replaceAll("\\", "/"));
    expect(readers.sort()).toEqual(["scripts/research-exits.ts", "src/lib/research/exit-v1.ts", "src/lib/research/format-exits.ts"]);
  });
});
