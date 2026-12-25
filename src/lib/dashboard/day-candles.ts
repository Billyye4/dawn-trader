import type { PrismaClient } from "@/generated/prisma/client";
import { CANDLE_MIN, etParts, session } from "@/lib/worker/schedule";
import type { DaySlot } from "./spans";

/**
 * One trading day's 15-minute candles for the 1D chart: a slot for every
 * quarter hour of market hours, in market time, so a missing candle shows as a
 * gap and the day keeps its full width while it fills in. Empty when there are
 * no candles for that day.
 */
export async function dayCandles(db: PrismaClient, symbol: string, day: string, now: Date): Promise<DaySlot[]> {
  const { start, end, candles } = session(day);
  const saved = await db.intradayBar.findMany({ where: { symbol, ts: { gte: start, lt: end, lte: now } } });
  if (saved.length === 0) return [];
  const byTime = new Map(saved.map((c) => [c.ts.getTime(), c]));
  const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
  const opens = etParts(start).minutes;
  return Array.from({ length: candles }, (_, i) => {
    const time = midnight + (opens + i * CANDLE_MIN) * 60;
    const c = byTime.get(start.getTime() + i * CANDLE_MIN * 60_000);
    return c ? { time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume } : { time };
  });
}
