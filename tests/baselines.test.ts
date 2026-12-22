import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { strongestFirst, trendStrength } from "@/lib/agent/baselines";

// The strongest-trend comparison (docs/research/agent-research-mode-v2.md).
// All symbols and prices are made up.

const stock = (symbol: string, price: number, sma50: unknown, atr14: unknown) => ({ symbol, price, indicators: { sma50, atr14 } });
const order = (...stocks: ReturnType<typeof stock>[]) => strongestFirst(stocks).map((s) => s.symbol);

describe("trend strength", () => {
  it("is the distance above the 50-day average, in daily swings", () => {
    expect(trendStrength(stock("FICTA", 110, 100, 5))).toBe(2);
    expect(trendStrength(stock("FICTA", 100, 100, 5))).toBe(0);
    expect(trendStrength(stock("FICTA", 90, 100, 5))).toBe(-2); // fell below its average since the screen
  });

  it.each([
    ["no average", undefined, 1], ["a null average", null, 1], ["a zero average", 0, 1], ["a negative average", -5, 1], ["NaN", NaN, 1], ["text", "100", 1],
    ["no ATR", 100, undefined], ["a zero ATR", 100, 0], ["a negative ATR", 100, -1], ["an infinite average", Infinity, 1],
  ])("is null with %s", (_name, sma50, atr14) => {
    expect(trendStrength(stock("FICTA", 110, sma50, atr14))).toBeNull();
  });

  it.each([[null], [undefined], ["text"], [[]], [5]])("is null when the indicators are %j", (indicators) => {
    expect(trendStrength({ price: 110, indicators })).toBeNull();
  });

  it("is null for a price that isn't a number", () => {
    expect(trendStrength(stock("FICTA", NaN, 100, 1))).toBeNull();
  });
});

describe("strongest first", () => {
  it("doesn't rank a stock first just for being jumpy", () => {
    // JUMPY is 20% above its average but moves 20 a day (1 swing). STEADY is 6% above and moves 3 (2 swings).
    expect(order(stock("JUMPY", 120, 100, 20), stock("STEADY", 106, 100, 3))).toEqual(["STEADY", "JUMPY"]);
  });

  it("goes by strength, not by the alphabet", () => {
    expect(order(stock("AAA", 101, 100, 1), stock("MMM", 103, 100, 1), stock("ZZZ", 102, 100, 1))).toEqual(["MMM", "ZZZ", "AAA"]);
  });

  it("breaks an exact tie by symbol, whatever order they came in", () => {
    expect(order(stock("BBB", 102, 100, 1), stock("AAA", 102, 100, 1))).toEqual(["AAA", "BBB"]);
    expect(order(stock("AAA", 102, 100, 1), stock("BBB", 102, 100, 1))).toEqual(["AAA", "BBB"]);
  });

  it("puts stocks with no strength last, even behind one below its average", () => {
    expect(order(stock("BBB", 110, undefined, 1), stock("AAA", 110, 100, 0), stock("LOW", 50, 100, 1))).toEqual(["LOW", "AAA", "BBB"]);
  });

  it("handles none and one", () => {
    expect(order()).toEqual([]);
    expect(order(stock("AAA", 1, null, null))).toEqual(["AAA"]);
  });

  it("leaves the list it was given alone", () => {
    const given = [stock("AAA", 101, 100, 1), stock("BBB", 105, 100, 1)];
    const copy = structuredClone(given);
    const ranked = strongestFirst(given);
    expect(given).toEqual(copy);
    expect(ranked).not.toBe(given);
    expect(ranked[0]).toBe(given[1]); // the same candidate, so its price and levels go with it
  });

  const value = fc.oneof(fc.double({ min: -10, max: 1_000 }), fc.integer({ min: 95, max: 105 }), fc.constantFrom(null, undefined, 0, NaN));
  const stocks = fc.uniqueArray(fc.record({ symbol: fc.stringMatching(/^[A-Z]{1,5}$/), price: fc.integer({ min: 95, max: 105 }), indicators: fc.record({ sma50: value, atr14: value }) }), { selector: (s) => s.symbol, maxLength: 10 });

  it("always returns the same stocks, strongest first, whatever order they came in", () => {
    fc.assert(fc.property(stocks.chain((s) => fc.tuple(fc.constant(s), fc.shuffledSubarray(s, { minLength: s.length }))), ([given, shuffled]) => {
      const ranked = strongestFirst(given);
      expect([...ranked].sort((a, b) => (a.symbol < b.symbol ? -1 : 1))).toEqual([...given].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)));
      for (let i = 1; i < ranked.length; i++) {
        const [a, b] = [trendStrength(ranked[i - 1]), trendStrength(ranked[i])];
        if (a === null) expect(b).toBeNull();
        else if (b !== null) expect(a > b || (a === b && ranked[i - 1].symbol < ranked[i].symbol)).toBe(true);
      }
      expect(strongestFirst(shuffled).map((s) => s.symbol)).toEqual(ranked.map((s) => s.symbol));
    }), { numRuns: 500 });
  });
});
