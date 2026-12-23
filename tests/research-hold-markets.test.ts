// The hold test on whole made-up markets: useless versions shouldn't pass, and a
// large real effect should. The note's own check used 900 null markets; this is a
// small repeat, so a change that breaks the method shows up here.

import { describe, expect, it } from "vitest";
import { compare, prepare, runVersions } from "@/lib/research/hold-v1";
import { madeUpMarket, type MarketKind } from "./helpers/markets";

function results(seed: number, kind: MarketKind) {
  const market = madeUpMarket(seed, 75, 1255, kind);
  const signals = new Map(market.stocks.map((s) => [s.bars as unknown, s.signals]));
  const series = market.stocks.map((s, i) => ({ symbol: `S${String(i).padStart(2, "0")}`, bars: s.bars }));
  const [sell, hold, swap] = runVersions(prepare(series, market.spy, (bars) => signals.get(bars)!), 25);
  return { hold: compare("hold", hold.average, sell.average), swap: compare("swap", swap.average, sell.average) };
}

describe("made-up markets", () => {
  it("passes neither version where nothing works", () => {
    let passes = 0;
    for (let m = 0; m < 9; m++) {
      const r = results(7000 + m, [{}, { uneven: 0.0004 }, { uneven: 0.0004, rough: true }][m % 3]);
      if (r.hold.passes || r.swap.passes) passes++;
    }
    expect(passes).toBeLessThanOrEqual(1); // of 9
  }, 60_000);

  it("passes holding where strong stocks fall back a lot, since holding buys fewer of them", () => {
    let passes = 0;
    for (let m = 0; m < 4; m++) {
      const r = results(8000 + m, { uneven: 0.0004, rough: true, strengthPays: -0.0015 });
      expect(r.hold.difference!).toBeGreaterThan(2);
      if (r.hold.passes) passes++;
    }
    expect(passes).toBeGreaterThanOrEqual(3); // of 4
  }, 60_000);
});
