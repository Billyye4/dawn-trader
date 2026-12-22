import fc from "fast-check";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { symbolSchema } from "@/lib/ingest/types";
import type { PriceBar } from "@/lib/indicators";
import { choose, DESIGN, qualify, runDesign, shiftPattern } from "@/lib/research/design";
import { formatDesign } from "@/lib/research/format-design";
import { CANDIDATES, EXITS, fires, LOOKBACK, marketByDate, signalsFor, SKIP } from "@/lib/research/trend-v2";
import { EXAMINED, LEARN, LEARN_V2, TEST, TEST_V2, UNIVERSE, UNIVERSE_V2, UNIVERSE_V2_ADDED } from "@/lib/research/universe";
import { walk } from "./helpers/bars";

/** Bars closing at `f(i)`, with a small range around the close. */
function shaped(n: number, f: (i: number) => number, range = 0.002): PriceBar[] {
  return walk(1, n).map((b, i) => {
    const close = f(i), open = close;
    return { ...b, open, close, high: close * (1 + range), low: close * (1 - range) };
  });
}
const at = (bars: PriceBar[], spy: PriceBar[]) => signalsFor(bars, spy).at(-1)!;
const steady = shaped(300, (i) => 100 * 1.0005 ** i);

describe("universe-v2", () => {
  it("is universe-v1 plus 100 new, valid, distinct symbols, frozen", () => {
    expect(UNIVERSE_V2).toHaveLength(150);
    expect(new Set(UNIVERSE_V2).size).toBe(150);
    expect(UNIVERSE_V2.slice(0, 50)).toEqual(UNIVERSE);
    for (const s of UNIVERSE_V2_ADDED) expect(symbolSchema.safeParse(s).success).toBe(true);
    for (const list of [UNIVERSE_V2, UNIVERSE_V2_ADDED, LEARN_V2, TEST_V2]) expect(Object.isFrozen(list)).toBe(true);
  });

  it("leaves out what was already examined, including Alphabet's other share class", () => {
    for (const s of [...EXAMINED, "GOOG", "SPY"]) expect(UNIVERSE_V2).not.toContain(s);
  });

  it("splits into 75 and 75 with no overlap, keeping universe-v1's halves on their own sides", () => {
    expect([LEARN_V2.length, TEST_V2.length]).toEqual([75, 75]);
    expect(LEARN_V2.filter((s) => TEST_V2.includes(s))).toEqual([]);
    expect([...LEARN_V2, ...TEST_V2].sort()).toEqual([...UNIVERSE_V2].sort());
    expect(LEARN_V2.slice(0, 25)).toEqual(LEARN);
    expect(TEST_V2.slice(0, 25)).toEqual(TEST);
    expect([LEARN_V2[25], TEST_V2[25], LEARN_V2[26]]).toEqual(UNIVERSE_V2_ADDED.slice(0, 3));
  });
});

describe("the six candidates", () => {
  it("are three ideas, each with and without the market filter", () => {
    expect(CANDIDATES.map((c) => c.id)).toEqual(["strength", "strength+market", "near-high", "near-high+market", "dip", "dip+market"]);
    expect(Object.keys(EXITS)).toEqual(["strength", "near-high", "dip"]);
  });

  it("need 252 earlier bars", () => {
    const s = signalsFor(steady, steady);
    expect(s.slice(0, LOOKBACK).every((x) => x === null)).toBe(true);
    expect(s.slice(LOOKBACK).every((x) => x !== null)).toBe(true);
  });

  it("strength compares the year up to a month ago with SPY, and equal isn't stronger", () => {
    expect(at(steady, steady).ideas.strength).toBe(false);
    expect(at(shaped(300, (i) => 100 * 1.0006 ** i), steady).ideas.strength).toBe(true);
    expect(at(shaped(300, (i) => 100 * 1.0004 ** i), steady).ideas.strength).toBe(false);
    // A jump inside the last month is left out; one just before it counts.
    const jump = (from: number) => shaped(300, (i) => 100 * 1.0005 ** i * (i >= from ? 1.2 : 1));
    expect(at(jump(299 - SKIP + 1), steady).ideas.strength).toBe(false);
    expect(at(jump(299 - SKIP), steady).ideas.strength).toBe(true);
    // The other end: the price 252 bars ago counts, the one before it doesn't.
    expect(at(shaped(300, (i) => 100 * 1.0005 ** i * (i <= 299 - LOOKBACK ? 0.9 : 1)), steady).ideas.strength).toBe(true);
    expect(at(shaped(300, (i) => 100 * 1.0005 ** i * (i < 299 - LOOKBACK ? 0.9 : 1)), steady).ideas.strength).toBe(false);
  });

  it("near its high means within 5% of the highest price of the last 252 bars", () => {
    const last = (close: number, peakAt = 280) => at(shaped(300, (i) => (i === peakAt ? 100 : i === 299 ? close : 90), 0), steady);
    expect(last(95).ideas["near-high"]).toBe(true);
    expect(last(94.99).ideas["near-high"]).toBe(false);
    expect(last(90, 299 - 251).ideas["near-high"]).toBe(false); // the oldest bar inside the window
    expect(last(90, 299 - 252).ideas["near-high"]).toBe(true); // just outside it
  });

  it("a dip is a sharp drop above the 200-day average", () => {
    const up = (i: number) => 100 * 1.002 ** i;
    expect(at(shaped(300, up), steady).ideas.dip).toBe(false); // no drop
    expect(at(shaped(300, (i) => (i > 296 ? up(296) * 0.98 ** (i - 296) : up(i))), steady).ideas.dip).toBe(true);
    const down = (i: number) => 100 * 0.998 ** i;
    expect(at(shaped(300, down), steady).ideas.dip).toBe(false); // a drop, but below the average
  });

  it("the market filter needs SPY above its own 200-day average", () => {
    const falling = shaped(300, (i) => 100 * 0.999 ** i);
    expect(at(steady, steady).marketUp).toBe(true);
    expect(at(steady, falling).marketUp).toBe(false);
    expect(marketByDate(steady).size).toBe(101);
    expect(marketByDate(shaped(250, () => 100)).values().next().value).toBe(false); // equal isn't above
    const s = { atr: 1, marketUp: false, ideas: { "strength": true, "near-high": true, "dip": false } };
    expect(CANDIDATES.map((c) => fires(c, s))).toEqual([true, false, true, false, false, false]);
    expect(CANDIDATES.map((c) => fires(c, { ...s, marketUp: true }))).toEqual([true, true, true, true, false, false]);
    expect(fires(CANDIDATES[0], null)).toBe(false);
  });

  it("have no signal where SPY is missing a day they need, or the price never moves", () => {
    for (const gone of [299, 299 - SKIP, 299 - LOOKBACK]) {
      expect(signalsFor(steady, steady.filter((_, i) => i !== gone)).at(-1)).toBeNull();
    }
    expect(at(shaped(300, () => 100, 0), steady)).toBeNull();
  });

  it("never peek: changing later prices changes no earlier signal (property)", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1e6 }), fc.integer({ min: 255, max: 330 }), (seed, cut) => {
      const a = walk(seed, 340), s = walk(seed + 1, 340);
      const wild = (b: PriceBar[]) => b.map((x, i) => (i < cut ? x : { ...x, open: x.open * 3, high: x.high * 3, low: x.low * 3, close: x.close * 3 }));
      expect(signalsFor(wild(a), wild(s)).slice(0, cut)).toEqual(signalsFor(a, s).slice(0, cut));
    }), { numRuns: 15 });
  });
});

describe("qualifying and choosing", () => {
  it("needs all three, each strictly", () => {
    expect(qualify({ mean: 0.1, excess: 1, cut: 0.9 }).qualifies).toBe(true);
    for (const bad of [{ mean: 0, excess: 1, cut: 0.5 }, { mean: 1, excess: 0, cut: -1 }, { mean: 2, excess: 1, cut: 1 }]) expect(qualify(bad).qualifies).toBe(false);
  });
  it.each([{ mean: null, excess: 1, cut: 0 }, { mean: 1, excess: null, cut: 0 }, { mean: 1, excess: 1, cut: null }])("fails on a missing number: %j", (r) => {
    expect(qualify(r).qualifies).toBe(false);
  });

  const r = (id: string, qualifies: boolean, lead: number | null) => ({ id, qualifies, lead });
  it("takes the largest lead among those that qualify, and the earlier one on a tie", () => {
    expect(choose([])).toBeNull();
    expect(choose([r("a", false, 9), r("b", false, 8)])).toBeNull();
    expect(choose([r("a", false, 9), r("b", true, 3), r("c", true, 4)])).toBe("c");
    expect(choose([r("a", true, 3), r("b", true, 3)])).toBe("a");
    expect(choose([r("a", true, null)])).toBeNull();
  });

  it("shares the 5% chance of a lucky pass between the six", () => {
    expect(DESIGN.baselineQuantile).toBeCloseTo(0.99167, 5);
    expect(DESIGN.repetitions).toBe(1000);
  });
});

describe("shifting signals to other dates", () => {
  it("keeps the number of signals and how they bunch, and wraps round", () => {
    const p = [true, true, false, false, false];
    expect(shiftPattern(p, 0)).toEqual(p);
    expect(shiftPattern(p, 1)).toEqual([true, false, false, false, true]);
    expect(shiftPattern(p, 4)).toEqual([false, true, true, false, false]);
    expect(shiftPattern([], 0)).toEqual([]);
    fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 60 }), fc.nat(59), (xs, k) => {
      const moved = shiftPattern(xs, k % xs.length), starts = (a: boolean[]) => a.filter((v, i) => v && !a.at(i - 1)!).length;
      expect(moved.filter(Boolean).length).toBe(xs.filter(Boolean).length);
      expect(starts(moved)).toBe(starts(xs));
    }));
  });
});

describe("the learn run", () => {
  const spy = walk(900, 900, "2022-01-03", 0.015);
  const series = LEARN_V2.slice(0, 4).map((symbol, i) => ({ symbol, bars: walk(i + 1, 900, "2022-01-03") }));
  const report = runDesign(series, spy, 40);

  it("refuses the test group, unknown symbols, duplicates and missing prices", () => {
    expect(() => runDesign([...series, { symbol: TEST_V2[0], bars: walk(9, 900) }], spy, 5)).toThrow(/Not in the learn group: AVGO/);
    expect(() => runDesign([{ symbol: "AAPL", bars: walk(9, 900) }], spy, 5)).toThrow(/Not in the learn group/);
    expect(() => runDesign([series[0], series[0]], spy, 5)).toThrow(/twice/);
    expect(() => runDesign([...series, { symbol: LEARN_V2[10], bars: [] }], spy, 5)).toThrow(/No stored prices for: .*research:fetch/);
    expect(() => runDesign(series, spy, 0)).toThrow(/Repetitions/);
  });

  it("gives the same report every time, in any order", () => {
    expect(JSON.stringify(runDesign([...series].reverse(), spy, 40))).toBe(JSON.stringify(report));
  });

  it("uses no bar after the fixed last day", () => {
    const start = "2024-06-03";
    const long = [{ symbol: LEARN_V2[0], bars: walk(1, 800, start) }], bench = walk(2, 800, start);
    const inside = (b: PriceBar[]) => b.filter((x) => x.ts <= new Date(DESIGN.through));
    expect(inside(long[0].bars).length).toBeLessThan(800);
    const full = runDesign(long, bench, 5);
    expect(full.lastBar).toBe(DESIGN.through);
    expect(full).toEqual(runDesign([{ symbol: LEARN_V2[0], bars: inside(long[0].bars) }], inside(bench), 5));
  });

  it("adds up, and applies the pass marks to its own numbers", () => {
    expect(report.candidates.map((c) => c.id)).toEqual(CANDIDATES.map((c) => c.id));
    for (const c of report.candidates) {
      expect(c.exits.targets + c.exits.stops + c.exits.timeExits).toBe(c.rule.n);
      expect(c.excess.n).toBeLessThanOrEqual(c.rule.n);
      expect(c).toMatchObject(qualify({ mean: c.rule.mean, excess: c.excess.mean, cut: c.shifted.cut }));
      if (c.lead !== null) expect(c.lead).toBeCloseTo((c.excess.mean! - c.shifted.median!) / c.shifted.spread!);
    }
    expect(report.chosen).toBe(choose(report.candidates));
  });

  it("reports a stock listed too recently and leaves it out", () => {
    const r = runDesign([...series, { symbol: "SPCX", bars: walk(5, 252, "2022-01-03") }], spy, 5);
    expect(r.symbols.skipped).toEqual([{ symbol: "SPCX", bars: 252 }]);
    expect(formatDesign(r)).toContain("SPCX 252");
  });

  it("finds nothing in random prices, even when some stocks simply grow faster", () => {
    // Evenly spread random entries passed 6 of 48 here on equal growth, and nearly every world with unequal growth.
    let passes = 0;
    for (let world = 0; world < 8; world++) {
      const s = LEARN_V2.slice(0, 6).map((symbol, i) => ({ symbol, bars: walk(world * 50 + i + 1, 700, "2022-01-03", 0.03, world % 2 ? (i - 2) * 0.0006 : 0) }));
      passes += runDesign(s, walk(world * 50 + 40, 700, "2022-01-03", 0.015, 0), 60).candidates.filter((c) => c.qualifies).length;
    }
    expect(passes).toBeLessThanOrEqual(1); // of 48
  });

  it("doesn't mistake always buying a winner for good timing", () => {
    // Half the stocks climb throughout and half fall. Strength owns the climbers, beats SPY and makes money, but any other dates would have too.
    const s = LEARN_V2.slice(0, 6).map((symbol, i) => ({ symbol, bars: walk(i + 300, 900, "2022-01-03", 0.02, i % 2 ? 0.002 : -0.001) }));
    const r = runDesign(s, walk(400, 900, "2022-01-03", 0.01, 0.0002), 60).candidates.find((c) => c.id === "strength")!;
    expect(r).toMatchObject({ makesMoney: true, beatsSpy: true, beatsShifted: false, qualifies: false });
  });

  it("finds a planted timing edge, and chooses the idea it was planted in", () => {
    // Each stock climbs for the day after it closes near its high, and drifts down otherwise.
    const planted = (seed: number) => {
      const out: PriceBar[] = [];
      let scale = 1;
      for (const [i, b] of walk(seed, 900, "2022-01-03", 0.02, 0).entries()) {
        const high = out.slice(-251).reduce((m, x) => Math.max(m, x.high), 0);
        if (i >= 252) scale *= out[i - 1].close >= 0.95 * high ? 1.003 : 0.9995;
        out.push({ ...b, open: b.open * scale, high: b.high * scale, low: b.low * scale, close: b.close * scale });
      }
      return out;
    };
    const r = runDesign(LEARN_V2.slice(0, 10).map((symbol, i) => ({ symbol, bars: planted(i + 500) })), walk(400, 900, "2022-01-03", 0.01, 0), 150);
    expect(r.candidates.find((c) => c.id === "near-high")).toMatchObject({ qualifies: true });
    expect(r.chosen).toMatch(/^near-high/);
  });

  it("prints every candidate and the choice, never undefined or NaN", () => {
    const empty = runDesign([], spy, 3);
    expect(empty.chosen).toBeNull();
    for (const text of [formatDesign(report), formatDesign(empty)]) {
      for (const c of CANDIDATES) expect(text).toContain(`\n${c.id}\n`);
      expect(text).toMatch(/Chosen: /);
      expect(text).not.toMatch(/undefined|NaN/);
    }
  });
});

describe("the research stays research", () => {
  it("the design command loads only the learn group", () => {
    const script = readFileSync("scripts/research-design.ts", "utf8");
    expect(script).toContain("loadSeries(db, LEARN_V2, now)");
    expect(script).not.toMatch(/TEST_V2|UNIVERSE_V2\b|\bTEST\b/);
  });
});
