// When the US stock market is closed on a weekday, or closes early. Pure
// functions of an ET calendar date ("2026-12-25"), with no imports, so the
// worker's schedule, the browser and the checklist can all use them.
//
// Source: the NYSE's official calendar, https://www.nyse.com/markets/hours-calendars,
// read 2026-12-21. It's published about three years ahead: add each new year
// when it appears and move CALENDAR_THROUGH. tests/market-calendar.test.ts
// recomputes every date from its rule, so a typo fails the tests.
//
// Surprise closures (a national day of mourning, a storm) aren't known ahead;
// add the date here if one is announced. After CALENDAR_THROUGH only weekends
// are known, and Today's health panel says so.

/** The last date the lists below cover. */
export const CALENDAR_THROUGH = "2028-12-31";

/** Weekdays with no trading at all, on the day the market observes them. */
export const HOLIDAYS: Readonly<Record<string, string>> = {
  "2026-01-01": "New Year's Day",
  "2026-01-19": "Martin Luther King Jr. Day",
  "2026-02-16": "Washington's Birthday",
  "2026-04-03": "Good Friday",
  "2026-05-25": "Memorial Day",
  "2026-06-19": "Juneteenth",
  "2026-07-03": "Independence Day",
  "2026-09-07": "Labor Day",
  "2026-11-26": "Thanksgiving",
  "2026-12-25": "Christmas Day",

  "2027-01-01": "New Year's Day",
  "2027-01-18": "Martin Luther King Jr. Day",
  "2027-02-15": "Washington's Birthday",
  "2027-03-26": "Good Friday",
  "2027-05-31": "Memorial Day",
  "2027-06-18": "Juneteenth",
  "2027-07-05": "Independence Day",
  "2027-09-06": "Labor Day",
  "2027-11-25": "Thanksgiving",
  "2027-12-24": "Christmas Day",

  // New Year's Day 2028 falls on a Saturday and isn't observed.
  "2028-01-17": "Martin Luther King Jr. Day",
  "2028-02-21": "Washington's Birthday",
  "2028-04-14": "Good Friday",
  "2028-05-29": "Memorial Day",
  "2028-06-19": "Juneteenth",
  "2028-07-04": "Independence Day",
  "2028-09-04": "Labor Day",
  "2028-11-23": "Thanksgiving",
  "2028-12-25": "Christmas Day",
};

/** Trading days whose regular session ends at 1 PM ET. */
export const EARLY_CLOSES: ReadonlySet<string> = new Set([
  "2026-11-27", "2026-12-24",
  "2027-11-26",
  "2028-07-03", "2028-11-24",
]);

/** Regular hours, in minutes after midnight ET. */
export const OPEN_MINUTES = 9 * 60 + 30;
export const CLOSE_MINUTES = 16 * 60;
export const EARLY_CLOSE_MINUTES = 13 * 60;

const DAY_MS = 86_400_000;
const atNoon = (date: string) => new Date(`${date}T12:00:00Z`);

/** The holiday the market is closed for on this date, or null. */
export function holidayName(date: string): string | null {
  return Object.hasOwn(HOLIDAYS, date) ? HOLIDAYS[date] : null;
}

/** Whether the market has a regular session on this ET date. False for a date that isn't valid. */
export function isTradingDay(date: string): boolean {
  const weekday = atNoon(date).getUTCDay(); // NaN for an invalid date
  return weekday >= 1 && weekday <= 5 && holidayName(date) === null;
}

/** When a trading day's regular session ends, in minutes after midnight ET. */
export function closeMinutes(date: string): number {
  return EARLY_CLOSES.has(date) ? EARLY_CLOSE_MINUTES : CLOSE_MINUTES;
}

/** The first trading day after this ET date. */
export function nextTradingDay(date: string): string {
  const start = atNoon(date).getTime();
  for (let days = 1; days <= 10; days++) {
    const next = new Date(start + days * DAY_MS).toISOString().slice(0, 10);
    if (isTradingDay(next)) return next;
  }
  throw new Error(`No trading day within 10 days of ${date}`);
}

/** The last trading day before this ET date. */
export function previousTradingDay(date: string): string {
  const start = atNoon(date).getTime();
  for (let days = 1; days <= 10; days++) {
    const before = new Date(start - days * DAY_MS).toISOString().slice(0, 10);
    if (isTradingDay(before)) return before;
  }
  throw new Error(`No trading day within 10 days before ${date}`);
}

/** The `count` trading days that end with this one, oldest first. */
export function tradingDaysTo(day: string, count: number): string[] {
  const days = [day];
  while (days.length < count) days.unshift(previousTradingDay(days[0]));
  return days;
}

/** Whole days from this ET date to the last one the calendar covers; negative once it has run out. */
export function calendarDaysLeft(date: string): number {
  return Math.round((atNoon(CALENDAR_THROUGH).getTime() - atNoon(date).getTime()) / DAY_MS);
}
