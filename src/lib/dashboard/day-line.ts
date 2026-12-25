import type { PrismaClient } from "@/generated/prisma/client";
import { addDays } from "@/lib/et-date";
import { isTradingDay, nextTradingDay } from "@/lib/market-calendar";
import { etParts, etToUtc } from "@/lib/worker/schedule";
import { onTheClock } from "./clock";
import type { DayLine } from "./spans";
import { thin } from "./today";

// One stock's price through one trading day, for the 1D chart on Markets. It's
// drawn from the quotes the worker saves anyway, so it adds no fetch: about one
// every 15 minutes in market hours, one an hour outside them, and none while
// the PC sleeps or the worker is stopped.

/** The most points sent to the page. A normal day has about 40. */
export const MAX_POINTS = 160;

/** The market's day turns over at 8 PM ET: overnight trading belongs to the next trading day. */
const DAY_ENDS = 20 * 60;
/** The day before stays on the chart until 4 AM ET, when pre-market trading starts. */
const DAY_SHOWS_FROM = 4 * 60;

const previousTradingDay = (date: string): string => {
  let day = addDays(date, -1);
  while (!isTradingDay(day)) day = addDays(day, -1);
  return day;
};

/** The trading day a moment belongs to. Weekends and holidays belong to the next one. */
export function tradingDayOf(at: Date): string {
  const { date, minutes } = etParts(at);
  return isTradingDay(date) && minutes < DAY_ENDS ? date : nextTradingDay(date);
}

/** When a trading day starts and ends: from 8 PM ET on the trading day before to 8 PM on the day itself. */
export const dayWindow = (day: string): { from: Date; to: Date } => ({ from: etToUtc(previousTradingDay(day), DAY_ENDS), to: etToUtc(day, DAY_ENDS) });

/** The newest trading day to show: today's from 4 AM ET, and until then the one before. */
export function dayShown(now: Date): string {
  const day = tradingDayOf(now);
  return now < etToUtc(day, DAY_SHOWS_FROM) ? previousTradingDay(day) : day;
}

/**
 * The newest trading day with a saved price, up to the one to show, or null
 * when there is none. The change is measured from the broker's previous close,
 * as in the figure under the price.
 */
export async function dayLine(db: PrismaClient, symbol: string, now: Date): Promise<DayLine | null> {
  const upTo = dayWindow(dayShown(now)).to;
  const newest = await db.quote.findFirst({ where: { symbol, ts: { lte: now, lt: upTo } }, orderBy: { ts: "desc" } });
  if (!newest) return null;
  const day = tradingDayOf(newest.ts);
  const quotes = await db.quote.findMany({
    where: { symbol, ts: { gte: dayWindow(day).from, lte: newest.ts } },
    orderBy: { ts: "asc" },
    select: { ts: true, last: true },
  });
  const base = newest.previousClose !== null && newest.previousClose > 0 ? newest.previousClose : null;
  const amount = base === null ? null : newest.last - base;
  return {
    day,
    points: thin(onTheClock(quotes.map((q) => ({ ts: q.ts, value: q.last }))), MAX_POINTS),
    previousClose: base,
    change: amount === null ? null : { amount, fraction: amount / base! },
  };
}
