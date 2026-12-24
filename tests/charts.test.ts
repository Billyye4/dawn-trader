// The charts' numbers: account spans on Today, and weekly candles and date
// ranges on Markets. All values are made up.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { accountHistory, accountSpan, firstDay, MAX_DAYS, MAX_INTRADAY } from "@/lib/dashboard/account-history";
import { dailyCandles, weeklyCandles, weekUnfinished, type Candle } from "@/lib/dashboard/markets";
import { ACCOUNT_SPANS, CANDLE_SPANS, monthsBack, spanStart, type AccountSpanLabel } from "@/lib/dashboard/spans";
import { accountSummary } from "@/lib/dashboard/today";
import { seedDemo } from "@/lib/demo/seed";
import { addDays, etDate } from "@/lib/et-date";
import { etToUtc } from "@/lib/worker/schedule";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

/** A reading at a market date and time. */
const at = (date: string, time: string, accountValue: number, seconds = 0) => {
  const [h, m] = time.split(":").map(Number);
  return { ts: new Date(etToUtc(date, h * 60 + m).getTime() + seconds * 1000), accountValue };
};
const TODAY = "2026-12-23"; // a Wednesday
const span = (label: AccountSpanLabel, rows: ReturnType<typeof at>[], today = TODAY) => accountSpan(label, rows, today);

describe("counting months back", () => {
  it.each([
    ["2026-12-23", 1, "2026-11-23"], ["2026-01-15", 1, "2025-12-15"], ["2026-03-31", 1, "2026-02-28"], ["2028-03-31", 1, "2028-02-29"],
    ["2028-02-29", 60, "2023-02-28"], ["2026-12-31", 3, "2026-09-30"], ["2026-12-23", 60, "2021-12-23"], ["2026-05-10", 12, "2025-05-10"],
  ])("%s, %d months: %s", (date, months, want) => { expect(monthsBack(date, months)).toBe(want); });
});

describe("where an account span starts", () => {
  it.each([
    ["1D", "2026-12-23"], ["1W", "2026-12-17"], ["1M", "2026-11-24"], ["YTD", "2026-01-01"], ["5Y", "2021-12-24"], ["All", null],
  ] as const)("%s: %s", (label, want) => { expect(firstDay(label, TODAY)).toBe(want); });
  it("on January 1, on a leap day and across a year", () => {
    expect([firstDay("YTD", "2027-01-01"), firstDay("1W", "2027-01-01"), firstDay("5Y", "2028-02-29"), firstDay("1M", "2028-03-30")]).toEqual(["2027-01-01", "2026-12-26", "2023-03-01", "2028-03-01"]);
  });
});

describe("an account span", () => {
  const rows = [
    at("2021-12-23", "16:00", 100), at("2021-12-24", "12:00", 110), at("2025-12-31", "16:00", 200), at("2026-01-02", "10:00", 210),
    at("2026-11-23", "10:00", 290), at("2026-11-23", "16:00", 300), at("2026-11-24", "16:00", 310), at("2026-12-16", "16:00", 400),
    at("2026-12-17", "10:00", 410), at("2026-12-22", "16:00", 500), at("2026-12-22", "23:59", 505), at("2026-12-23", "00:00", 506), at("2026-12-23", "10:00", 495),
  ];
  it.each([
    ["1D", -10, "today", 505], ["1W", 95, "in the past week", 400], ["1M", 195, "in the past month", 300], ["YTD", 295, "this year", 200], ["5Y", 395, "in the past 5 years", 100], ["All", 395, "since Dec 23, 2021", 100],
  ] as const)("%s counts from the last reading before it", (label, change, over, first) => {
    const s = span(label, rows);
    expect(s).toMatchObject({ label, change, over });
    expect([s.points[0].value, s.points.at(-1)!.value]).toEqual([first, 495]);
  });
  it("shows every reading up to a week, and one a day after that", () => {
    expect(span("1D", rows).points).toEqual([
      { time: Date.UTC(2026, 11, 22, 23, 59) / 1000, value: 505 }, { time: Date.UTC(2026, 11, 23, 0, 0) / 1000, value: 506 }, { time: Date.UTC(2026, 11, 23, 10, 0) / 1000, value: 495 },
    ]);
    expect(span("1M", rows).points).toEqual([
      { time: "2026-11-23", value: 300 }, { time: "2026-11-24", value: 310 }, { time: "2026-12-16", value: 400 }, { time: "2026-12-17", value: 410 }, { time: "2026-12-22", value: 505 }, { time: "2026-12-23", value: 495 },
    ]);
  });
  it("readings that start inside a span give every such span the same change, since the first one", () => {
    const young = [at("2026-12-17", "11:31", 50), at("2026-12-17", "16:00", 90), at("2026-12-21", "10:00", 95), at("2026-12-23", "10:00", 80)];
    for (const label of ["1W", "1M", "YTD", "5Y", "All"] as const) expect(span(label, young)).toMatchObject({ change: 30, over: "since Dec 17" });
    expect(span("1D", young)).toMatchObject({ change: -15, over: "today" });
  });
  it("needs two points", () => {
    for (const label of ACCOUNT_SPANS) {
      expect(span(label, [])).toEqual({ label, points: [], change: null, over: "" });
      expect(span(label, [at(TODAY, "10:00", 5)])).toMatchObject({ change: null, points: [{ value: 5 }] });
    }
    // Two readings on the first day make a line for a day or a week, but only one daily point.
    const firstDayOnly = [at(TODAY, "10:00", 5), at(TODAY, "11:00", 7)];
    expect(ACCOUNT_SPANS.map((l) => span(l, firstDayOnly).change)).toEqual([2, 2, null, null, null, null]);
    expect(span("1D", [at("2026-12-20", "10:00", 5)])).toMatchObject({ change: null }); // nothing since
  });
  it("no change is zero, not missing", () => { expect(span("1D", [at(TODAY, "10:00", 5), at(TODAY, "11:00", 5)]).change).toBe(0); });
  it("two readings in one second, or in the hour the clocks repeat, never go back in time", () => {
    expect(span("1D", [at(TODAY, "10:00", 1), at(TODAY, "10:01", 2), { ...at(TODAY, "10:01", 3), ts: new Date(at(TODAY, "10:01", 3).ts.getTime() + 400) }]).points.map((p) => p.value)).toEqual([1, 3]);
    // Nov 1, 2026: 1:50 AM comes twice.
    const twice = ["2026-11-01T05:30:00Z", "2026-11-01T05:50:00Z", "2026-11-01T06:40:00Z", "2026-11-01T07:10:00Z"].map((ts, i) => ({ ts: new Date(ts), accountValue: i }));
    expect(accountSpan("1D", twice, "2026-11-01").points.map((p) => p.value)).toEqual([0, 2, 3]);
  });
  it.each([["2026-03-08", "clocks go forward"], ["2026-11-01", "clocks go back"]])("a day ends at midnight market time, also on %s, when the %s", (date) => {
    const s = accountSpan("All", [at(addDays(date, -1), "12:00", 1), at(addDays(date, -1), "23:59", 2), at(date, "00:00", 3), at(date, "23:59", 4), at(addDays(date, 1), "00:00", 5)], addDays(date, 1));
    expect(s.points.slice(1)).toEqual([{ time: date, value: 4 }, { time: addDays(date, 1), value: 5 }]);
  });
  it("an evening reading belongs to that market day, though it's the next day in UTC", () => {
    expect(span("All", [at("2026-12-21", "21:00", 1), at("2026-12-22", "21:00", 2)]).points.map((p) => p.time)).toEqual(["2026-12-21", "2026-12-22"]);
  });
  it("readings in one minute stay apart", () => { expect(span("1D", [at(TODAY, "10:00", 1, 5), at(TODAY, "10:00", 2, 40)]).points).toHaveLength(2); });
  it("with nothing since the span began, only the last reading before it is left", () => {
    expect(span("1D", [at("2026-12-18", "10:00", 5), at("2026-12-21", "10:00", 9)])).toMatchObject({ change: null, points: [{ value: 9 }] });
  });
  it("thins long histories: a busy week, and two years of days", () => {
    const busy = Array.from({ length: 1000 }, (_, i) => ({ ts: new Date(etToUtc("2026-12-17", 0).getTime() + i * 60_000 * 9), accountValue: i }));
    expect(span("1W", busy).points).toHaveLength(MAX_INTRADAY);
    const years = Array.from({ length: 730 }, (_, i) => at(addDays("2024-12-24", i), "16:00", i));
    const { points, change } = span("All", years);
    expect([points.length, points[0].value, points.at(-1)!.value, change]).toEqual([MAX_DAYS, 0, 729, 729]);
  });
  it("sends a bounded number of points, in order, with both ends kept", () => {
    fc.assert(fc.property(fc.array(fc.record({ gap: fc.integer({ min: 1, max: 4_000_000 }), value: fc.integer({ min: 1, max: 9999 }) }), { minLength: 2, maxLength: 1200 }), (steps) => {
      let t = etToUtc("2020-01-02", 600).getTime();
      const list = steps.map(({ gap, value }) => ({ ts: new Date((t += gap * 1000)), accountValue: value }));
      const today = etDate(list.at(-1)!.ts);
      for (const label of ACCOUNT_SPANS) {
        const { points, change } = accountSpan(label, list, today);
        expect(points.length).toBeLessThanOrEqual(label === "1D" || label === "1W" ? MAX_INTRADAY : MAX_DAYS);
        for (let i = 1; i < points.length; i++) if (!(points[i].time > points[i - 1].time)) throw new Error(`${label} goes back in time`);
        expect(points.at(-1)!.value).toBe(list.at(-1)!.accountValue);
        if (change !== null) expect(change).toBe(points.at(-1)!.value - points[0].value);
      }
    }), { numRuns: 60, seed: 3 });
  });
});

describe("from the database", () => {
  beforeEach(async () => { await db.portfolioSnapshot.deleteMany(); await db.bar.deleteMany(); await db.symbol.deleteMany(); });
  const now = etToUtc(TODAY, 12 * 60);
  const save = (rows: ReturnType<typeof at>[]) => db.portfolioSnapshot.createMany({ data: rows.map((r) => ({ ...r, cash: 1, buyingPower: 1 })) });

  it("today's change is the same one the account summary shows, and later readings don't count", async () => {
    await save([at("2026-12-22", "10:00", 100), at("2026-12-22", "20:00", 120), at(TODAY, "09:31", 125), at(TODAY, "11:45", 131), at(TODAY, "13:00", 999)]);
    const spans = await accountHistory(db, now);
    expect(spans.map((s) => s.label)).toEqual([...ACCOUNT_SPANS]);
    expect(spans[0].change).toBe(11);
    expect(spans[0].change).toBe((await accountSummary(db, now))!.change!.amount);
    expect(spans.flatMap((s) => s.points).some((p) => p.value === 999)).toBe(false);
  });
  it("gives empty spans before the first reading", async () => {
    expect((await accountHistory(db, now)).every((s) => s.points.length === 0 && s.change === null)).toBe(true);
  });
  it("reads every stored bar of one stock, not only the last year", async () => {
    await db.symbol.createMany({ data: [{ symbol: "TEST" }, { symbol: "OTHER" }] });
    const bar = (symbol: string, ts: string) => ({ symbol, interval: "day", ts: new Date(ts), open: 1, high: 1, low: 1, close: 1, volume: 1, fetchedAt: now });
    await db.bar.createMany({ data: [bar("TEST", "2021-12-23"), bar("TEST", "2026-12-22"), bar("OTHER", "2026-12-22"), bar("TEST", "2026-12-24")] });
    expect((await dailyCandles(db, "TEST", now)).map((c) => c.time)).toEqual(["2021-12-23", "2026-12-22"]);
    expect(weeklyCandles(await dailyCandles(db, "NONE", now))).toEqual([]);
  });
});

const c = (time: string, open: number, high: number, low: number, close: number, volume = 100): Candle => ({ time, open, high, low, close, volume });

describe("weekly candles", () => {
  it("take the first open, last close, highest high, lowest low and all the volume", () => {
    expect(weeklyCandles([
      c("2026-12-07", 10, 12, 9, 11), c("2026-12-08", 11, 15, 10, 14), c("2026-12-09", 14, 14, 7, 8), c("2026-12-10", 8, 9, 8, 9), c("2026-12-11", 9, 13, 9, 12, 50),
      c("2026-12-14", 12, 13, 11, 13),
    ])).toEqual([c("2026-12-07", 10, 15, 7, 12, 450), c("2026-12-14", 12, 13, 11, 13)]);
  });
  it("a holiday week uses the days it has, and a week across New Year stays one week", () => {
    expect(weeklyCandles([c("2026-01-20", 1, 2, 1, 2), c("2026-01-23", 2, 3, 2, 3)]).map((w) => w.time)).toEqual(["2026-01-20"]); // Monday was a holiday
    expect(weeklyCandles([c("2026-12-31", 1, 2, 1, 2), c("2027-01-04", 2, 3, 2, 3)])).toHaveLength(2);
    expect(weeklyCandles([c("2025-12-29", 1, 2, 1, 2), c("2026-01-02", 2, 3, 2, 3)])).toEqual([c("2025-12-29", 1, 3, 1, 3, 200)]);
  });
  it("a missing week isn't joined to the next, even on the same weekday", () => {
    expect(weeklyCandles([c("2026-12-01", 1, 1, 1, 1), c("2026-12-15", 2, 2, 2, 2)])).toHaveLength(2);
  });
  it("leaves the daily candles as they were", () => {
    const daily = [c("2026-12-07", 1, 1, 1, 1), c("2026-12-08", 2, 2, 2, 2)];
    weeklyCandles(daily);
    expect(daily[0]).toEqual(c("2026-12-07", 1, 1, 1, 1));
  });
  it("for any days: nothing is lost, and each week holds its days", () => {
    const day = fc.record({ skip: fc.integer({ min: 1, max: 6 }), prices: fc.array(fc.integer({ min: 1, max: 999 }), { minLength: 4, maxLength: 4 }), volume: fc.integer({ min: 0, max: 1000 }) });
    fc.assert(fc.property(fc.array(day, { minLength: 1, maxLength: 60 }), (steps) => {
      let date = "2026-01-01";
      const daily = steps.map(({ skip, prices, volume }) => { date = addDays(date, skip); return c(date, prices[0], Math.max(...prices), Math.min(...prices), prices[1], volume); });
      const weekly = weeklyCandles(daily);
      const sum = (list: Candle[]) => list.reduce((n, x) => n + x.volume, 0);
      expect(sum(weekly)).toBe(sum(daily));
      weekly.forEach((w, i) => {
        const inside = daily.filter((d) => d.time >= w.time && (i === weekly.length - 1 || d.time < weekly[i + 1].time));
        expect(w).toMatchObject({ open: inside[0].open, close: inside.at(-1)!.close, high: Math.max(...inside.map((d) => d.high)), low: Math.min(...inside.map((d) => d.low)) });
        expect(new Set(inside.map((d) => Math.floor((Date.parse(d.time) / 86_400_000 + 3) / 7))).size).toBe(1); // one Monday-to-Sunday week
      });
    }), { numRuns: 200, seed: 4 });
  });
  it.each([
    ["2026-12-22", true], ["2026-12-24", false], ["2026-12-18", false], ["2026-12-17", true], ["2026-11-25", true], ["2026-11-27", false],
  ])("the week of %s can still change: %s", (time, want) => { expect(weekUnfinished([c(time, 1, 1, 1, 1)])).toBe(want); }); // Dec 25 is a holiday, Nov 27 a short Friday
  it("no candles, no unfinished week", () => { expect(weekUnfinished([])).toBe(false); });
});

describe("the candle chart's spans", () => {
  const daily = Array.from({ length: 800 }, (_, i) => c(addDays("2024-10-15", i), 1, 1, 1, 1)); // through 2026-12-23
  it("go by date, counted back from the last candle, for daily and weekly alike", () => {
    expect(daily.at(-1)!.time).toBe("2026-12-23");
    const starts = (list: Candle[]) => CANDLE_SPANS.map((s) => list[spanStart(list, s.label)].time);
    expect(starts(daily)).toEqual(["2026-11-24", "2026-09-24", "2026-06-24", "2025-12-24", "2024-10-15"]);
    const weekly = weeklyCandles(daily);
    expect(weekly.at(-1)!.time).toBe("2026-12-21");
    expect(starts(weekly)).toEqual(["2026-11-23", "2026-09-28", "2026-06-22", "2025-12-22", "2024-10-15"]);
  });
  it("show everything when there's less than the span, and cope with nothing", () => {
    for (const { label } of CANDLE_SPANS) {
      expect(spanStart(daily.slice(-5), label)).toBe(0);
      expect(spanStart([], label)).toBe(0);
    }
  });
});

describe("the demo", () => {
  it("has enough account history for every span to show something different", { timeout: 60_000 }, async () => {
    await db.portfolioSnapshot.deleteMany(); await db.bar.deleteMany(); await db.symbol.deleteMany();
    const now = new Date("2026-12-04T19:00:00Z");
    await seedDemo(db, now);
    const spans = await accountHistory(db, now);
    const lengths = Object.fromEntries(spans.map((s) => [s.label, s.points.length]));
    expect(spans.every((s) => s.points.length >= 3 && s.change !== null)).toBe(true);
    expect(lengths["1M"]).toBeLessThan(lengths.YTD);
    expect(lengths.YTD).toBeLessThan(lengths.All);
    expect(new Set(spans.map((s) => s.over)).size).toBeGreaterThanOrEqual(5); // 5Y reaches past the start, like All
    expect(new Set(spans.filter((s) => s.label !== "5Y").map((s) => s.change)).size).toBe(5);
  });
});
