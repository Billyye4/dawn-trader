// Counting day trades from the order history for the checklist's day-trade
// rule. All symbols and orders are made up.

import { describe, expect, it } from "vitest";
import { DAY_TRADE_WEEKDAYS, dayTradeActivity, lastWeekdays, type OrderRow } from "@/lib/checklist/day-trades";

const NOW = new Date("2027-01-12T17:00:00Z"); // Tuesday, 12:00 PM ET
const order = (symbol: string, side: string, createdAt: string, state = "filled"): OrderRow => ({ symbol, side, state, createdAt: new Date(createdAt) });

describe("lastWeekdays", () => {
  it("skips weekends and includes today", () => {
    expect(lastWeekdays("2027-01-12", 7)).toEqual(["2027-01-12", "2027-01-11", "2027-01-08", "2027-01-07", "2027-01-06", "2027-01-05", "2027-01-04"]);
  });

  it("starts from Friday on a weekend", () => {
    expect(lastWeekdays("2027-01-10", 2)).toEqual(["2027-01-08", "2027-01-07"]); // Sunday
    expect(lastWeekdays("2027-01-09", 1)).toEqual(["2027-01-08"]); // Saturday
  });

  it("crosses months and years", () => {
    expect(lastWeekdays("2027-01-01", 3)).toEqual(["2027-01-01", "2026-12-31", "2026-12-30"]);
  });

  it("looks back 7 weekdays, so up to two market holidays still leave 5 trading days", () => {
    expect(DAY_TRADE_WEEKDAYS).toBe(7);
  });
});

describe("dayTradeActivity", () => {
  it("counts a filled buy and sell of one symbol on one day as a day trade", () => {
    const r = dayTradeActivity([order("AAA", "buy", "2027-01-08T15:00:00Z"), order("AAA", "sell", "2027-01-08T19:00:00Z")], NOW);
    expect(r).toEqual({ count: 1, boughtToday: [], soldToday: [] });
  });

  it("doesn't count a buy and a sell on different days, or of different symbols", () => {
    const r = dayTradeActivity([
      order("AAA", "buy", "2027-01-07T15:00:00Z"), order("AAA", "sell", "2027-01-08T15:00:00Z"),
      order("BBB", "buy", "2027-01-08T15:00:00Z"), order("CCC", "sell", "2027-01-08T16:00:00Z"),
    ], NOW);
    expect(r.count).toBe(0);
  });

  it("counts each same-day buy-and-sell pair once", () => {
    const day = (h: number) => `2027-01-11T${String(h).padStart(2, "0")}:00:00Z`;
    expect(dayTradeActivity([order("AAA", "buy", day(15)), order("AAA", "sell", day(16)), order("AAA", "buy", day(17)), order("AAA", "sell", day(18))], NOW).count).toBe(2);
    expect(dayTradeActivity([order("AAA", "buy", day(15)), order("AAA", "buy", day(16)), order("AAA", "sell", day(18))], NOW).count).toBe(1);
  });

  it("uses the ET date: an evening order in UTC's next day is still the same ET day", () => {
    // 7:30 PM ET on Jan 8 is 00:30 UTC on Jan 9.
    const r = dayTradeActivity([order("AAA", "buy", "2027-01-08T15:00:00Z"), order("AAA", "sell", "2027-01-09T00:30:00Z")], NOW);
    expect(r.count).toBe(1);
  });

  it("counts only the last 7 weekdays", () => {
    const pair = (date: string) => [order("AAA", "buy", `${date}T15:00:00Z`), order("AAA", "sell", `${date}T16:00:00Z`)];
    expect(dayTradeActivity(pair("2027-01-04"), NOW).count).toBe(1); // the 7th weekday back
    expect(dayTradeActivity(pair("2027-01-01"), NOW).count).toBe(0); // the 8th
  });

  it("counts filled and partly filled orders, not open, cancelled, rejected or failed ones", () => {
    const at = (h: number) => `2027-01-08T${h}:00:00Z`;
    expect(dayTradeActivity([order("AAA", "buy", at(15), "partially_filled"), order("AAA", "sell", at(16), "FILLED")], NOW).count).toBe(1);
    for (const state of ["queued", "confirmed", "cancelled", "canceled", "rejected", "failed"]) {
      expect(dayTradeActivity([order("AAA", "buy", at(15)), order("AAA", "sell", at(16), state)], NOW).count).toBe(0);
    }
  });

  it("lists today's buys and sells, open ones included, cancelled ones not", () => {
    const r = dayTradeActivity([
      order("BBB", "buy", "2027-01-12T15:00:00Z", "queued"),
      order("AAA", "buy", "2027-01-12T14:45:00Z"),
      order("CCC", "SELL", "2027-01-12T15:30:00Z"),
      order("DDD", "buy", "2027-01-12T15:00:00Z", "cancelled"),
      order("EEE", "buy", "2027-01-11T15:00:00Z"), // yesterday
      order("FFF", "buy", "2027-01-12T15:00:00Z", "canceled"), // the other spelling
      order("GGG", "sell", "2027-01-12T15:00:00Z", "rejected"),
      order("HHH", "buy", "2027-01-12T15:00:00Z", "failed"),
    ], NOW);
    expect(r).toEqual({ count: 0, boughtToday: ["AAA", "BBB"], soldToday: ["CCC"] });
  });

  it("counts today's completed day trade too", () => {
    const r = dayTradeActivity([order("AAA", "buy", "2027-01-12T14:45:00Z"), order("AAA", "sell", "2027-01-12T16:00:00Z")], NOW);
    expect(r).toEqual({ count: 1, boughtToday: ["AAA"], soldToday: ["AAA"] });
  });

  it("ignores orders created after now, and sides it doesn't know", () => {
    const r = dayTradeActivity([
      order("AAA", "buy", "2027-01-12T16:00:00Z"), order("AAA", "sell", "2027-01-12T17:00:01Z"),
      order("BBB", "short", "2027-01-12T16:00:00Z"),
    ], NOW);
    expect(r).toEqual({ count: 0, boughtToday: ["AAA"], soldToday: [] });
  });

  it("returns nothing for no orders, and on a weekend counts the week before", () => {
    expect(dayTradeActivity([], NOW)).toEqual({ count: 0, boughtToday: [], soldToday: [] });
    const sunday = new Date("2027-01-10T17:00:00Z");
    expect(dayTradeActivity([order("AAA", "buy", "2027-01-08T15:00:00Z"), order("AAA", "sell", "2027-01-08T16:00:00Z")], sunday).count).toBe(1);
  });
});
