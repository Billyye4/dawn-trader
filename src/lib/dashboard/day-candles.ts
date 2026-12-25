import type { PrismaClient } from "@/generated/prisma/client";
import { WEEK_DAYS } from "@/lib/ingest/candles";
import { previousTradingDay, tradingDaysTo } from "@/lib/market-calendar";
import { CANDLE_MIN, etParts, session } from "@/lib/worker/schedule";
import { dayShown } from "./day-line";
import type { DaySlot, WeekCandles } from "./spans";

type Saved = Awaited<ReturnType<typeof between>>;

const between = (db: PrismaClient, symbol: string, from: Date, before: Date, now: Date) =>
  db.intradayBar.findMany({ where: { symbol, ts: { gte: from, lt: before, lte: now } }, orderBy: { ts: "asc" } });

/** A slot for every quarter hour of a day's market hours, in market time, empty where there's no candle. */
function slotsOf(day: string, saved: Saved): DaySlot[] {
  const { start, candles } = session(day);
  const byTime = new Map(saved.map((c) => [c.ts.getTime(), c]));
  const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
  const opens = etParts(start).minutes;
  return Array.from({ length: candles }, (_, i) => {
    const time = midnight + (opens + i * CANDLE_MIN) * 60;
    const c = byTime.get(start.getTime() + i * CANDLE_MIN * 60_000);
    return c ? { time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume } : { time };
  });
}

/**
 * One trading day's 15-minute candles for the 1D chart. A missing candle shows
 * as a gap, and the day keeps its full width while it fills in. Empty when
 * there are no candles for that day.
 */
export async function dayCandles(db: PrismaClient, symbol: string, day: string, now: Date): Promise<DaySlot[]> {
  const { start, end } = session(day);
  const saved = await between(db, symbol, start, end, now);
  return saved.length === 0 ? [] : slotsOf(day, saved);
}

/**
 * The past week's 15-minute candles for the 1W chart: the last 5 trading days,
 * counting today once it has a candle. Days before the first saved candle are
 * left out, and a day missing in between stays as a gap. The change is measured
 * from the daily close before the first day, or from its open when that close
 * isn't stored. Null when there are no candles.
 */
export async function weekCandles(db: PrismaClient, symbol: string, now: Date): Promise<WeekCandles | null> {
  const shown = dayShown(now);
  const all = tradingDaysTo(shown, WEEK_DAYS + 1);
  const saved = await between(db, symbol, session(all[0]).start, session(shown).end, now);
  const hasToday = saved.some((c) => c.ts >= session(shown).start);
  const week = hasToday ? all.slice(1) : all.slice(0, -1);
  const mine = saved.filter((c) => c.ts >= session(week[0]).start);
  if (mine.length === 0) return null;
  const days = week.filter((d) => session(d).end > mine[0].ts);

  const before = previousTradingDay(days[0]);
  const bar = await db.bar.findFirst({ where: { symbol, interval: "day", ts: new Date(before) }, select: { close: true } });
  const base = bar?.close ?? mine[0].open;
  const amount = mine[mine.length - 1].close - base;
  return {
    days,
    slots: days.flatMap((d) => slotsOf(d, mine)),
    previousClose: bar ? { day: before, value: bar.close } : null,
    change: { amount, fraction: amount / base },
  };
}
