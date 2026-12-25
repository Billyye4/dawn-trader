// Market holidays and early closes (src/lib/market-calendar.ts) and the places
// that use them: the session pill, the wait on riskier limit changes, the
// worker's refresh rate, the agent's slots and the health panel's reminder.

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { scheduledAgentKey } from "@/lib/agent/run";
import { formatEt, nextRegularOpen } from "@/lib/checklist/limit-edits";
import { CALENDAR_WARN_DAYS, health } from "@/lib/dashboard/today";
import { addDays } from "@/lib/et-date";
import {
  CALENDAR_THROUGH, calendarDaysLeft, closeMinutes, EARLY_CLOSES, holidayName, HOLIDAYS, isTradingDay, nextTradingDay, previousTradingDay, tradingDaysTo,
} from "@/lib/market-calendar";
import { sessionLabel } from "@/lib/market-session";
import { dueJobs, etParts, etToUtc, inRefreshWindow, inRegularHours } from "@/lib/worker/schedule";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

/** An ET wall time, e.g. et("2026-12-24", 13, 0). */
const et = (date: string, hour: number, minute = 0) => etToUtc(date, hour * 60 + minute);

// ---- The NYSE's rules, worked out here on their own to check the typed list ----

const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d, 12)).toISOString().slice(0, 10);
const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
/** The nth given weekday of a month; n = -1 is the last one. */
function nth(y: number, m: number, weekday: number, n: number): string {
  const all = Array.from({ length: 31 }, (_, i) => day(y, m, i + 1)).filter((d) => Number(d.slice(5, 7)) === m && weekdayOf(d) === weekday);
  return n < 0 ? all.at(n)! : all[n - 1];
}
/** Easter Sunday (Gregorian computus). */
function easter(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 19 * l) / 433);
  const month = Math.floor((h + l - 7 * m + 90) / 25);
  return day(y, month, (h + l - 7 * m + 33 * month + 19) % 32);
}
/** Saturday moves to Friday, Sunday to Monday. */
const observed = (date: string) => addDays(date, weekdayOf(date) === 6 ? -1 : weekdayOf(date) === 0 ? 1 : 0);

function rules(y: number) {
  const holidays: Record<string, string> = {
    [nth(y, 1, 1, 3)]: "Martin Luther King Jr. Day",
    [nth(y, 2, 1, 3)]: "Washington's Birthday",
    [addDays(easter(y), -2)]: "Good Friday",
    [nth(y, 5, 1, -1)]: "Memorial Day",
    [observed(day(y, 6, 19))]: "Juneteenth",
    [observed(day(y, 7, 4))]: "Independence Day",
    [nth(y, 9, 1, 1)]: "Labor Day",
    [nth(y, 11, 4, 4)]: "Thanksgiving",
    [observed(day(y, 12, 25))]: "Christmas Day",
  };
  // A Saturday New Year's Day would move into the old year, so it isn't observed.
  if (weekdayOf(day(y, 1, 1)) !== 6) holidays[observed(day(y, 1, 1))] = "New Year's Day";
  const open = (d: string) => weekdayOf(d) >= 1 && weekdayOf(d) <= 5 && !(d in holidays);
  const early = [day(y, 7, 3), addDays(nth(y, 11, 4, 4), 1), day(y, 12, 24)].filter(open);
  return { holidays, early };
}

describe("the calendar", () => {
  it.each([2026, 2027, 2028])("matches the NYSE's own rules for %i", (y) => {
    const { holidays, early } = rules(y);
    expect(Object.fromEntries(Object.entries(HOLIDAYS).filter(([d]) => d.startsWith(`${y}-`)))).toEqual(holidays);
    expect([...EARLY_CLOSES].filter((d) => d.startsWith(`${y}-`)).sort()).toEqual(early.sort());
  });

  it("covers whole years through its end date, with every date a weekday", () => {
    const dates = [...Object.keys(HOLIDAYS), ...EARLY_CLOSES];
    expect(new Set(dates).size).toBe(dates.length); // a day is closed or short, never both
    expect(dates.every((d) => weekdayOf(d) >= 1 && weekdayOf(d) <= 5 && d <= CALENDAR_THROUGH)).toBe(true);
    expect(CALENDAR_THROUGH).toBe("2028-12-31");
    expect([...new Set(dates.map((d) => d.slice(0, 4)))].sort()).toEqual(["2026", "2027", "2028"]);
  });

  it("knows trading days, holidays and closes", () => {
    expect(isTradingDay("2026-12-24")).toBe(true);
    expect(closeMinutes("2026-12-24")).toBe(13 * 60);
    expect(isTradingDay("2026-12-25")).toBe(false);
    expect(holidayName("2026-12-25")).toBe("Christmas Day");
    expect(isTradingDay("2026-12-26")).toBe(false); // Saturday
    expect(holidayName("2026-12-26")).toBeNull();
    expect(isTradingDay("2026-12-28")).toBe(true);
    expect(closeMinutes("2026-12-28")).toBe(16 * 60);
  });

  it("handles the odd years: no New Year's holiday in 2028, and Dec 24 2027 is a holiday, not a short day", () => {
    expect(isTradingDay("2027-12-31")).toBe(true);
    expect(holidayName("2028-01-01")).toBeNull();
    expect(nextTradingDay("2027-12-31")).toBe("2028-01-03");
    expect(isTradingDay("2027-12-24")).toBe(false);
    expect(EARLY_CLOSES.has("2027-12-24")).toBe(false);
  });

  it("finds the next trading day over weekends and holidays", () => {
    expect(nextTradingDay("2026-12-22")).toBe("2026-12-23");
    expect(nextTradingDay("2026-12-24")).toBe("2026-12-28");
    expect(nextTradingDay("2026-12-31")).toBe("2027-01-04");
    expect(nextTradingDay("2027-01-15")).toBe("2027-01-19"); // the Friday before a Monday holiday
  });

  it("falls back to weekdays past its end, and refuses dates that aren't dates", () => {
    expect(isTradingDay("2029-12-25")).toBe(true); // a Tuesday the list doesn't cover
    expect(isTradingDay("2029-12-29")).toBe(false); // a Saturday
    for (const bad of ["", "not-a-date", "2026-13-01", "toString", "__proto__"]) {
      expect(isTradingDay(bad)).toBe(false);
      expect(holidayName(bad)).toBeNull();
      expect(() => nextTradingDay(bad)).toThrow();
    }
  });

  it("counts the days it still covers", () => {
    expect(calendarDaysLeft("2028-12-31")).toBe(0);
    expect(calendarDaysLeft("2028-12-01")).toBe(30);
    expect(calendarDaysLeft("2029-01-01")).toBe(-1);
  });
});

describe("the trading days before", () => {
  it("skips weekends and holidays, and undoes nextTradingDay", () => {
    expect(previousTradingDay("2026-12-28")).toBe("2026-12-24");
    expect(previousTradingDay("2026-12-27")).toBe("2026-12-24");
    expect(previousTradingDay("2027-01-04")).toBe("2026-12-31");
    for (let day = "2026-01-05"; day < "2028-12-20"; day = nextTradingDay(day)) expect(previousTradingDay(nextTradingDay(day))).toBe(day);
    for (const bad of ["", "nope"]) expect(() => previousTradingDay(bad)).toThrow();
  });

  it("lists as many as asked, oldest first, ending with the day itself", () => {
    expect(tradingDaysTo("2026-12-28", 5)).toEqual(["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-28"]);
    expect(tradingDaysTo("2026-12-28", 1)).toEqual(["2026-12-28"]);
  });
});

describe("the session pill", () => {
  const text = (date: string, h: number, m = 0) => sessionLabel(et(date, h, m));
  it.each([
    ["a holiday", "2026-12-25", 11, 0, false, "Closed for Christmas Day · opens Monday 9:30 AM ET"],
    ["early on a holiday", "2027-01-01", 8, 0, false, "Closed for New Year's Day · opens Monday 9:30 AM ET"],
    ["a Monday holiday", "2027-01-18", 12, 0, false, "Closed for Martin Luther King Jr. Day · opens Tuesday 9:30 AM ET"],
    ["a midweek holiday", "2026-11-26", 12, 0, false, "Closed for Thanksgiving · opens Friday 9:30 AM ET"],
    ["a short day before 1 PM", "2026-12-24", 12, 59, true, "Regular hours · until 1:00 PM ET"],
    ["a short day at 1 PM", "2026-12-24", 13, 0, false, "After the close · opens Monday 9:30 AM ET"],
    ["the evening before a holiday", "2026-11-25", 17, 0, false, "After the close · opens Friday 9:30 AM ET"],
    ["a normal evening", "2026-12-22", 17, 0, false, "After the close · opens tomorrow 9:30 AM ET"],
    ["a weekend before a Monday holiday", "2027-01-16", 12, 0, false, "Weekend · opens Tuesday 9:30 AM ET"],
    ["a normal Sunday", "2026-12-20", 12, 0, false, "Weekend · opens Monday 9:30 AM ET"],
    ["a normal morning", "2026-12-22", 9, 29, false, "Before the open · regular hours at 9:30 AM ET"],
    ["a normal day", "2026-12-22", 9, 30, true, "Regular hours · until 4:00 PM ET"],
  ] as const)("%s", (_name, date, h, m, open, label) => {
    expect(text(date, h, m)).toEqual({ open, text: label });
  });

  it("agrees with the worker about when regular hours are on (properties)", () => {
    const instant = fc.integer({ min: Date.UTC(2026, 0, 2) / 60_000, max: Date.UTC(2029, 5, 1) / 60_000 }).map((m) => new Date(m * 60_000));
    fc.assert(fc.property(instant, (now) => sessionLabel(now).open === inRegularHours(now)), { numRuns: 1000 });
  });
});

describe("the wait on a riskier limit change", () => {
  it.each([
    ["the evening of a short day before a Friday holiday", et("2026-12-24", 18), et("2026-12-28", 9, 30)],
    ["the morning of a holiday", et("2026-12-25", 8), et("2026-12-28", 9, 30)],
    ["the Friday before a Monday holiday", et("2027-01-15", 17), et("2027-01-19", 9, 30)],
    ["the morning of a short day: that morning", et("2026-12-24", 8), et("2026-12-24", 9, 30)],
  ])("%s", (_name, now, open) => {
    expect(nextRegularOpen(now)).toEqual(open);
  });

  it("always lands on a trading day's open, and never sooner than the weekday-only rule did (properties)", () => {
    const weekdayOnly = (now: Date) => {
      const { date, weekday, minutes } = etParts(now);
      if (weekday >= 1 && weekday <= 5 && minutes < 570) return etToUtc(date, 570);
      let d = addDays(date, 1);
      while (weekdayOf(d) === 0 || weekdayOf(d) === 6) d = addDays(d, 1);
      return etToUtc(d, 570);
    };
    const instant = fc.integer({ min: Date.UTC(2026, 0, 1) / 1000, max: Date.UTC(2029, 5, 1) / 1000 }).map((s) => new Date(s * 1000));
    fc.assert(fc.property(instant, (now) => {
      const open = nextRegularOpen(now);
      return open > now && isTradingDay(etParts(open).date) && formatEt(open).includes("9:30 AM") && open >= weekdayOnly(now);
    }), { numRuns: 1000 });
  });
});

describe("the worker's refresh rate", () => {
  const due = (now: Date, minutesAgo: number) => {
    const last = new Date(now.getTime() - minutesAgo * 60_000);
    return dueJobs(now, { bars: now, earnings: now, quotes: last, portfolio: last });
  };
  it("is hourly on a holiday and after an early close, and still runs", () => {
    expect(due(et("2026-12-23", 11), 15)).toEqual(["quotes", "portfolio"]); // a normal day
    expect(due(et("2026-12-24", 12, 59), 15)).toEqual(["quotes", "portfolio"]);
    expect(due(et("2026-12-24", 13), 15)).toEqual([]);
    expect(due(et("2026-12-25", 11), 15)).toEqual([]);
    expect(due(et("2026-12-25", 11), 60)).toEqual(["quotes", "portfolio"]); // the unknown-order check keeps running
    expect(inRefreshWindow(et("2026-12-25", 11))).toBe(true);
  });
});

describe("the agent's slots", () => {
  it("skip a closed day and end at an early close", () => {
    expect(scheduledAgentKey(et("2026-12-25", 8, 30))).toBeNull();
    expect(scheduledAgentKey(et("2026-12-25", 12, 30))).toBeNull();
    expect(scheduledAgentKey(et("2026-12-24", 8, 30))).toBe("2026-12-24:preopen");
    expect(scheduledAgentKey(et("2026-12-24", 12, 30))).toBe("2026-12-24:midday");
    expect(scheduledAgentKey(et("2026-12-24", 12, 59))).toBe("2026-12-24:midday");
    expect(scheduledAgentKey(et("2026-12-24", 13))).toBeNull();
    expect(scheduledAgentKey(et("2026-12-23", 15, 59))).toBe("2026-12-23:midday");
    expect(scheduledAgentKey(et("2026-12-23", 16))).toBeNull();
    expect(scheduledAgentKey(et("2026-12-28", 8, 30))).toBe("2026-12-28:preopen");
  });
});

describe("the health panel's reminder", () => {
  const line = async (date: string) => (await health(db, et(date, 12))).checks.find((c) => c.name === "Market calendar");
  it("shows only when the dates are nearly used up, and is a problem once they are", async () => {
    expect(CALENDAR_WARN_DAYS).toBe(60);
    expect(await line("2026-12-22")).toBeUndefined();
    expect(await line("2028-11-01")).toBeUndefined(); // 60 days left
    expect(await line("2028-11-02")).toMatchObject({ ok: true, text: expect.stringContaining("Holiday dates end on 2028-12-31") });
    expect(await line("2028-12-31")).toMatchObject({ ok: true });
    expect(await line("2029-01-01")).toMatchObject({ ok: false, text: expect.stringContaining("Holiday dates ended on 2028-12-31") });
  });
});
