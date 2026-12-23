// Which day a stock Dawn bought is sold on, and from what minute.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { simulate, VALIDATION } from "@/lib/backtest/engine";
import { BEFORE_CLOSE_MINUTES, HOLD_DAYS, lastDay, timeIsUp } from "@/lib/checklist/hold-limit";
import { addDays, etDate } from "@/lib/et-date";
import type { PriceBar } from "@/lib/indicators";
import { closeMinutes, isTradingDay } from "@/lib/market-calendar";
import type { ScreenSignal } from "@/lib/screen/rules";
import { etToUtc } from "@/lib/worker/schedule";

const at = (date: string, time: string) => { const [h, m] = time.split(":").map(Number); return etToUtc(date, h * 60 + m); };

it("is 20 days, the backtest's own number", () => {
  // The kill switch, alert and settings texts say "day 20". Change them if this ever changes.
  expect(HOLD_DAYS).toBe(20);
  expect(HOLD_DAYS).toBe(VALIDATION.maxHoldingBars);
});

describe("the last day", () => {
  it.each([
    ["a month without holidays", "2026-03-02", "2026-03-27"],
    ["over Christmas and New Year", "2026-12-15", "2027-01-13"],
    ["bought on Christmas Eve", "2026-12-24", "2027-01-25"], // Christmas, New Year's Day and MLK Day don't count
    ["over a clock change", "2027-03-01", "2027-03-29"], // Good Friday, 26 March
    ["bought on a Friday", "2027-01-08", "2027-02-05"],
    ["bought on a Saturday counts from Monday (demo only)", "2027-01-09", "2027-02-08"],
    ["ends on an early close", "2027-10-29", "2027-11-26"],
  ])("%s", (_, bought, last) => expect(lastDay(at(bought, "12:00"))).toBe(last));

  it("goes by market time, not UTC", () => {
    expect(lastDay(at("2027-01-05", "9:30"))).toBe("2027-02-02");
    expect(lastDay(at("2027-01-05", "23:59"))).toBe("2027-02-02"); // already the 6th in UTC
    expect(lastDay(at("2027-01-06", "0:00"))).toBe("2027-02-03");
  });

  it("is always the 20th trading day, counted one by one", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 700 * 1440 }), (minutes) => {
      const bought = new Date(Date.UTC(2026, 0, 2) + minutes * 60_000);
      const last = lastDay(bought);
      let days = 0;
      for (let d = etDate(bought); d <= last; d = addDays(d, 1)) days += Number(isTradingDay(d));
      expect([days, isTradingDay(last)]).toEqual([20, true]);
    }), { numRuns: 400 });
  });

  it("is the day the backtest sells on", () => {
    // Flat prices, so nothing but the time limit ends a trade.
    const dates: string[] = [];
    for (let d = "2026-01-02"; dates.length < 300; d = addDays(d, 1)) if (isTradingDay(d)) dates.push(d);
    const bars: PriceBar[] = dates.map((d) => ({ ts: new Date(`${d}T00:00:00Z`), open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }));
    const yes = { passed: true, indicators: { atr14: 1 } } as ScreenSignal;
    const trades = simulate(bars, "in-sample", VALIDATION, () => yes).filter((t) => t.outcome === "time");
    expect(trades.length).toBeGreaterThan(10);
    for (const t of trades) expect(lastDay(at(t.entryAt!.slice(0, 10), "9:30"))).toBe(t.exitAt!.slice(0, 10));
  });
});

describe("time is up", () => {
  const bought = at("2027-01-05", "12:30"); // last day 2027-02-02
  it.each([
    ["on the day it was bought", "2027-01-05", "15:59", false],
    ["at the close the day before", "2027-02-01", "15:59", false],
    ["on the morning of the last day", "2027-02-02", "9:30", false],
    ["a minute too early", "2027-02-02", "15:44", false],
    ["15 minutes before the close", "2027-02-02", "15:45", true],
    ["at the last minute", "2027-02-02", "15:59", true],
    ["at the next open", "2027-02-03", "9:30", true],
    ["weeks later", "2027-03-15", "11:00", true],
  ] as const)("%s: %s %s", (_, date, time, up) => expect(timeIsUp(bought, at(date, time))).toBe(up));

  it("starts 15 minutes before an early close too", () => {
    const early = at("2027-10-29", "12:00");
    expect(closeMinutes("2027-11-26") - BEFORE_CLOSE_MINUTES).toBe(12 * 60 + 45);
    expect([timeIsUp(early, at("2027-11-26", "12:44")), timeIsUp(early, at("2027-11-26", "12:45"))]).toEqual([false, true]);
  });

  it("isn't, for a date that isn't valid or a purchase in the future", () => {
    expect(timeIsUp(at("2027-06-01", "12:00"), at("2027-01-05", "15:59"))).toBe(false);
  });
});
