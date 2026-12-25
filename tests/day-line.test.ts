// The 1D chart on Markets: which trading day it shows, which saved prices
// belong to it, and the change it reports. Prices are made up.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { onTheClock } from "@/lib/dashboard/clock";
import { dayLine, dayShown, dayWindow, MAX_POINTS, tradingDayOf } from "@/lib/dashboard/day-line";
import { watchlistRows } from "@/lib/dashboard/markets";
import { isTradingDay } from "@/lib/market-calendar";
import { etToUtc } from "@/lib/worker/schedule";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

/** A market date and time, like "2026-12-23 09:30". */
const et = (text: string) => {
  const [date, time] = text.split(" ");
  const [h, m] = time.split(":").map(Number);
  return etToUtc(date, h * 60 + m);
};
const quote = (text: string, last: number, previousClose: number | null = 100, symbol = "TESTA") =>
  db.quote.create({ data: { symbol, ts: et(text), last, previousClose, fetchedAt: et(text) } });
const clockTimes = (points: { time: number | string }[]) => points.map((p) => new Date(Number(p.time) * 1000).toISOString().slice(5, 16).replace("T", " "));

beforeEach(async () => {
  await db.quote.deleteMany();
  await db.bar.deleteMany();
  await db.symbol.deleteMany();
  for (const symbol of ["TESTA", "TESTB"]) await db.symbol.create({ data: { symbol, onWatchlist: true } });
});

describe("the trading day a moment belongs to", () => {
  it.each([
    ["2026-12-23 00:00", "2026-12-23"], ["2026-12-23 09:30", "2026-12-23"], ["2026-12-23 19:59", "2026-12-23"],
    ["2026-12-23 20:00", "2026-12-24"], // overnight trading belongs to the next day
    ["2026-12-24 16:00", "2026-12-24"], // an early close is still that day
    ["2026-12-24 20:00", "2026-12-28"], ["2026-12-25 12:00", "2026-12-28"], // Christmas is a Friday
    ["2026-12-18 20:00", "2026-12-21"], ["2026-12-19 12:00", "2026-12-21"], ["2026-12-20 20:30", "2026-12-21"],
    ["2026-12-31 21:00", "2027-01-04"], // across New Year
  ])("%s ET: %s", (when, day) => { expect(tradingDayOf(et(when))).toBe(day); });

  it.each([
    ["2026-12-23", "2026-12-22 20:00", "2026-12-23 20:00"], ["2026-12-21", "2026-12-18 20:00", "2026-12-21 20:00"], ["2026-12-28", "2026-12-24 20:00", "2026-12-28 20:00"],
    ["2026-03-09", "2026-03-06 20:00", "2026-03-09 20:00"], ["2026-11-02", "2026-10-30 20:00", "2026-11-02 20:00"], // the clocks change between these
  ])("%s runs from %s to %s", (day, from, to) => { expect(dayWindow(day)).toEqual({ from: et(from), to: et(to) }); });

  it("puts every moment in exactly the window of its own day", () => {
    fc.assert(fc.property(fc.integer({ min: Date.UTC(2026, 0, 2), max: Date.UTC(2027, 11, 20) }), (t) => {
      const day = tradingDayOf(new Date(t));
      const { from, to } = dayWindow(day);
      expect(isTradingDay(day)).toBe(true);
      expect(from.getTime()).toBeLessThanOrEqual(t);
      expect(to.getTime()).toBeGreaterThan(t);
    }));
  });
});

describe("the day the chart shows", () => {
  it.each([
    ["2026-12-23 04:00", "2026-12-23"], ["2026-12-23 09:19", "2026-12-23"], ["2026-12-23 19:30", "2026-12-23"],
    ["2026-12-23 21:00", "2026-12-23"], ["2026-12-24 03:59", "2026-12-23"], // the finished day stays up overnight
    ["2026-12-24 04:00", "2026-12-24"], ["2026-12-26 12:00", "2026-12-24"], ["2026-12-28 03:59", "2026-12-24"], ["2026-12-28 04:00", "2026-12-28"],
  ])("at %s ET: %s", (now, day) => { expect(dayShown(et(now))).toBe(day); });
});

describe("a day's line", () => {
  it("has the day's saved prices in market time, and none from the days around it", async () => {
    await quote("2026-12-22 19:59", 90, 88);
    await quote("2026-12-22 20:00", 101);
    await quote("2026-12-23 09:30", 102);
    await quote("2026-12-23 15:45", 99.5);
    await quote("2026-12-23 09:45", 500, 100, "TESTB");
    const line = await dayLine(db, "TESTA", et("2026-12-23 15:50"));
    expect(line!.day).toBe("2026-12-23");
    expect(line!.points.map((p) => p.value)).toEqual([101, 102, 99.5]);
    expect(clockTimes(line!.points)).toEqual(["12-22 20:00", "12-23 09:30", "12-23 15:45"]);
    expect(line!.previousClose).toBe(100);
    expect(line!.change).toEqual({ amount: -0.5, fraction: -0.005 });
  });

  it("shows the same change as the figure under the price", async () => {
    await quote("2026-12-23 09:30", 104, 101.25);
    await quote("2026-12-23 14:00", 107.5, 101.25);
    const now = et("2026-12-23 14:05");
    const row = (await watchlistRows(db, now)).find((r) => r.symbol === "TESTA")!;
    expect((await dayLine(db, "TESTA", now))!.change).toEqual(row.change);
  });

  it("keeps the finished day overnight, then moves on at 4 AM", async () => {
    await quote("2026-12-23 15:00", 105);
    await quote("2026-12-23 19:30", 106);
    await quote("2026-12-23 21:00", 107, 106);
    await quote("2026-12-24 04:00", 108, 106);
    const evening = await dayLine(db, "TESTA", et("2026-12-23 22:00"));
    expect(evening).toMatchObject({ day: "2026-12-23", previousClose: 100, change: { amount: 6 } });
    expect(evening!.points.map((p) => p.value)).toEqual([105, 106]);
    const morning = await dayLine(db, "TESTA", et("2026-12-24 04:00"));
    expect(morning).toMatchObject({ day: "2026-12-24", previousClose: 106, change: { amount: 2 } });
    expect(morning!.points.map((p) => p.value)).toEqual([107, 108]);
  });

  it("doesn't count a price from exactly 8 PM in the day that just ended", async () => {
    await quote("2026-12-23 15:00", 105);
    await quote("2026-12-23 20:00", 200, 105);
    expect((await dayLine(db, "TESTA", et("2026-12-23 20:00")))!.points.map((p) => p.value)).toEqual([105]);
  });

  it("goes back to the last day with prices when the worker wasn't running", async () => {
    await quote("2026-12-21 10:00", 101);
    await quote("2026-12-21 15:00", 103);
    expect(await dayLine(db, "TESTA", et("2026-12-23 12:00"))).toMatchObject({ day: "2026-12-21", change: { amount: 3 } });
  });

  it("shows Friday through the weekend, and the day before a holiday", async () => {
    await quote("2026-12-18 10:00", 101);
    await quote("2026-12-18 15:00", 102);
    expect((await dayLine(db, "TESTA", et("2026-12-20 23:00")))!.day).toBe("2026-12-18");
    await quote("2026-12-24 12:55", 109);
    expect((await dayLine(db, "TESTA", et("2026-12-25 12:00")))!.day).toBe("2026-12-24");
  });

  it("ignores prices from later than now", async () => {
    await quote("2026-12-23 10:00", 101);
    await quote("2026-12-23 11:00", 150);
    expect((await dayLine(db, "TESTA", et("2026-12-23 10:30")))!.points.map((p) => p.value)).toEqual([101]);
  });

  it("is null for a stock with no saved prices", async () => {
    await quote("2026-12-23 10:00", 101, 100, "TESTB");
    expect(await dayLine(db, "TESTA", et("2026-12-23 12:00"))).toBeNull();
    expect(await dayLine(db, "NOSUCH", et("2026-12-23 12:00"))).toBeNull();
  });

  it.each([[null], [0], [-5]])("gives no change when the previous close is %s", async (previousClose) => {
    await quote("2026-12-23 10:00", 101, previousClose);
    await quote("2026-12-23 11:00", 102, previousClose);
    expect(await dayLine(db, "TESTA", et("2026-12-23 12:00"))).toMatchObject({ previousClose: null, change: null, points: [{ value: 101 }, { value: 102 }] });
  });

  it("measures from the newest previous close, if the broker corrects it during the day", async () => {
    await quote("2026-12-23 10:00", 101, 100);
    await quote("2026-12-23 11:00", 102, 99);
    expect(await dayLine(db, "TESTA", et("2026-12-23 12:00"))).toMatchObject({ previousClose: 99, change: { amount: 3 } });
  });

  it("sends a busy day as a limited number of points, first and last kept", async () => {
    const from = et("2026-12-23 09:30").getTime();
    await db.quote.createMany({ data: Array.from({ length: 380 }, (_, i) => ({ symbol: "TESTA", ts: new Date(from + i * 60_000), last: 100 + i, previousClose: 100, fetchedAt: new Date(from) })) });
    const { points } = (await dayLine(db, "TESTA", et("2026-12-23 16:00")))!;
    expect(points).toHaveLength(MAX_POINTS);
    expect([points[0].value, points.at(-1)!.value]).toEqual([100, 479]);
  });

  it("only reads: no price is added, and nothing is fetched", async () => {
    await quote("2026-12-23 10:00", 101);
    await dayLine(db, "TESTA", et("2026-12-23 12:00"));
    expect([await db.quote.count(), await db.ingestRun.count()]).toEqual([1, 0]);
  });
});

describe("market-time points", () => {
  it("are always in order, with the later of two readings in one second", () => {
    const s = (ms: number, value: number) => ({ ts: new Date(et("2026-12-23 10:00").getTime() + ms), value });
    expect(onTheClock([s(0, 1), s(400, 2), s(1000, 3)]).map((p) => p.value)).toEqual([2, 3]);
    expect(onTheClock([])).toEqual([]);
  });
});
