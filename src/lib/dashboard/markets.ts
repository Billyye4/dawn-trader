import type { PrismaClient } from "@/generated/prisma/client";
import { addDays } from "@/lib/et-date";
import { isTradingDay } from "@/lib/market-calendar";

// What the Markets screen reads: one row per watchlist symbol, and the daily
// bars for the selected symbol's chart.

export interface WatchRow {
  symbol: string;
  name: string | null;
  /** Latest quote, or the last daily close when there's no quote yet. */
  price: number | null;
  priceAt: Date | null;
  /** Change against the previous close, from the quote or the last two bars. */
  change: { amount: number; fraction: number } | null;
  /** Daily closes over the last 30 calendar days, oldest first. */
  closes: number[];
  bars: number;
}

const DAY_MS = 86_400_000;

export async function watchlistRows(db: PrismaClient, now: Date): Promise<WatchRow[]> {
  const symbols = await db.symbol.findMany({ where: { onWatchlist: true }, orderBy: { symbol: "asc" } });
  return Promise.all(
    symbols.map(async ({ symbol, name }) => {
      const [quote, recent, count] = await Promise.all([
        db.quote.findFirst({ where: { symbol, ts: { lte: now } }, orderBy: { ts: "desc" } }),
        db.bar.findMany({
          where: { symbol, interval: "day", ts: { gte: new Date(now.getTime() - 30 * DAY_MS), lte: now } },
          orderBy: { ts: "asc" },
          select: { ts: true, close: true },
        }),
        db.bar.count({ where: { symbol, interval: "day" } }),
      ]);
      const lastBar = recent.at(-1) ?? null;
      const prevBar = recent.at(-2) ?? null;
      const price = quote?.last ?? lastBar?.close ?? null;
      // A quote's previous close is the broker's; without a quote, compare the last two bars.
      const base = quote ? (quote.previousClose ?? lastBar?.close ?? null) : (prevBar?.close ?? null);
      const change =
        price !== null && base !== null && base > 0 ? { amount: price - base, fraction: (price - base) / base } : null;
      return {
        symbol,
        name,
        price,
        priceAt: quote?.ts ?? lastBar?.ts ?? null,
        change,
        closes: recent.map((b) => b.close),
        bars: count,
      };
    }),
  );
}

export interface Candle {
  /** The bar's date, "YYYY-MM-DD". */
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Every stored daily bar of a stock, for its chart, oldest first. Bars are stored at midnight UTC of their trading day. */
export async function dailyCandles(db: PrismaClient, symbol: string, now: Date): Promise<Candle[]> {
  const bars = await db.bar.findMany({
    where: { symbol, interval: "day", ts: { lte: now } },
    orderBy: { ts: "asc" },
  });
  return bars.map((b) => ({
    time: b.ts.toISOString().slice(0, 10),
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));
}

/** The Monday of a date's week. */
const monday = (date: string): string => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Daily candles, oldest first, joined into weeks from Monday to Friday. Each is dated by its first trading day. */
export function weeklyCandles(daily: readonly Candle[]): Candle[] {
  const weeks: Candle[] = [];
  let week = "";
  for (const d of daily) {
    const w = weeks.at(-1);
    if (!w || monday(d.time) !== week) {
      week = monday(d.time);
      weeks.push({ ...d });
      continue;
    }
    w.high = Math.max(w.high, d.high);
    w.low = Math.min(w.low, d.low);
    w.close = d.close;
    w.volume += d.volume;
  }
  return weeks;
}

/** Whether the last day's week has more trading days to come, so its candle can still change. */
export function weekUnfinished(daily: readonly Candle[]): boolean {
  const last = daily.at(-1);
  if (!last) return false;
  const friday = addDays(monday(last.time), 4);
  for (let day = addDays(last.time, 1); day <= friday; day = addDays(day, 1)) if (isTradingDay(day)) return true;
  return false;
}
