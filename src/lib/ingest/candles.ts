import type { PrismaClient } from "@/generated/prisma/client";
import { dayShown } from "@/lib/dashboard/day-line";
import { isTradingDay, previousTradingDay, tradingDaysTo } from "@/lib/market-calendar";
import { CANDLE_MIN, etParts, session } from "@/lib/worker/schedule";
import { type IngestResult, recorded, type Rejection } from "./ingest";
import { type DateRange, type MarketDataProvider, type QuarterHourInput, quarterHourSchema } from "./types";

// 15-minute candles for the 1D and 1W charts on Markets, and nothing else: they
// have their own table, so nothing that picks, scores or trades can read them
// as days. They come along with a quotes run (candlesWithNextQuotes), so they
// add no Claude run, and a problem with them never touches the prices.

const CANDLE_MS = CANDLE_MIN * 60_000;
/** How many trading days the 1W chart shows. */
export const WEEK_DAYS = 5;
/** A week of trading days can take 9 calendar days around a holiday, and the chart may still be on the day before. */
export const KEEP_DAYS = 14;
const BATCH = 500;

/** The last candle of a trading day starts here. */
const lastCandle = (day: string) => new Date(session(day).end.getTime() - CANDLE_MS);

/**
 * The candles to ask for now: every finished one of the past week, so any
 * missed while the PC slept come too, and so do corrections. 75 stocks for a
 * week still fit in one answer. While the market is closed it's null, unless
 * something is missing: a day's end, or a stock's whole week, as after it joins
 * the watchlist or splits.
 */
export async function candlesToAsk(db: PrismaClient, symbols: string[], now: Date): Promise<DateRange | null> {
  let last = dayShown(now);
  const finished = new Date(Math.floor(now.getTime() / CANDLE_MS) * CANDLE_MS);
  // Before the day's first candle is finished, the week ends with the day before.
  if (finished <= session(last).start) last = previousTradingDay(last);
  const days = tradingDaysTo(last, WEEK_DAYS);
  const from = session(days[0]).start;
  const { end } = session(last);
  if (finished < end) return { from, to: finished };

  const window = { from, to: end };
  const ends = await db.intradayBar.groupBy({ by: ["ts"], where: { ts: { in: days.map(lastCandle) } } });
  if (ends.length < days.length) return window;
  // Only stocks that did trade this week, by their daily bars, so an unknown ticker isn't asked for all night.
  const traded = await db.bar.groupBy({ by: ["symbol"], where: { symbol: { in: symbols }, interval: "day", ts: { gte: new Date(days[0]) } } });
  const have = new Set((await db.intradayBar.groupBy({ by: ["symbol"], where: { ts: { gte: from, lt: end } } })).map((c) => c.symbol));
  return traded.some((b) => !have.has(b.symbol)) ? window : null;
}

const FIGURES = ["open", "high", "low", "close", "volume"] as const;

/** Checks and saves the candles that came with the quotes run just before. */
export async function ingestCandles(
  db: PrismaClient, options: { provider: MarketDataProvider; now: Date; symbols: string[]; window: DateRange },
): Promise<IngestResult> {
  const { provider, now, symbols, window } = options;
  return recorded(db, "candles", provider, now, async () => {
    const answer = provider.takeCandles?.() ?? { candles: [], problems: ["the request for 15-minute candles got no answer"] };
    if (answer.candles.length === 0 && answer.problems.length > 0) throw new Error(answer.problems.join("; "));

    const asked = new Set(symbols);
    const inSession = (ts: Date) => {
      const { date } = etParts(ts);
      return isTradingDay(date) && ts >= session(date).start && ts < session(date).end;
    };
    const rejected: Rejection[] = answer.problems.map((reason) => ({ reason }));
    const valid = new Map<string, QuarterHourInput>();
    for (const item of answer.candles) {
      const parsed = quarterHourSchema.safeParse(item);
      const symbol = typeof item?.symbol === "string" ? item.symbol.slice(0, 12) : undefined;
      if (!parsed.success) {
        rejected.push({ symbol, reason: parsed.error.issues.map((i) => i.message).join("; ") });
      } else if (!asked.has(parsed.data.symbol)) {
        rejected.push({ symbol, reason: "symbol was not requested" });
      } else if (parsed.data.ts < window.from || !inSession(parsed.data.ts)) {
        rejected.push({ symbol, reason: "candle is outside market hours" });
      } else if (parsed.data.ts.getTime() + CANDLE_MS <= now.getTime()) {
        // One still going is left for the next run, when it's finished.
        valid.set(`${parsed.data.symbol} ${parsed.data.ts.getTime()}`, parsed.data);
      }
    }

    if (valid.size === 0 && rejected.length === 0) throw new Error("no 15-minute candles came back");
    // Every stock should have one from the latest day. In its first half hour a stock may
    // simply not have one yet, so then any from the week will do.
    const { start } = session(etParts(new Date(window.to.getTime() - 1)).date);
    const since = window.to.getTime() - start.getTime() > 2 * CANDLE_MS ? start : window.from;
    const got = new Set([...valid.values()].filter((c) => c.ts >= since).map((c) => c.symbol));
    for (const symbol of symbols) {
      if (!got.has(symbol) && !rejected.some((r) => r.symbol === symbol)) rejected.push({ symbol, reason: "no 15-minute candles returned" });
    }

    // Each run brings the whole week again, so only what's new or changed is written.
    const stored = await db.intradayBar.findMany({ where: { symbol: { in: symbols }, ts: { gte: window.from } } });
    const before = new Map(stored.map((c) => [`${c.symbol} ${c.ts.getTime()}`, c]));
    const fresh = [...valid].filter(([key, c]) => FIGURES.some((f) => before.get(key)?.[f] !== c[f])).map(([, c]) => c);
    for (let i = 0; i < fresh.length; i += BATCH) {
      await db.$transaction(fresh.slice(i, i + BATCH).map(({ symbol, ts, open, high, low, close, volume }) => {
        const values = { open, high, low, close, volume, fetchedAt: now };
        return db.intradayBar.upsert({ where: { symbol_ts: { symbol, ts } }, create: { symbol, ts, ...values }, update: values });
      }));
    }
    await db.intradayBar.deleteMany({ where: { ts: { lt: new Date(now.getTime() - KEEP_DAYS * 86_400_000) } } });
    return { written: fresh.length, rejected };
  });
}
