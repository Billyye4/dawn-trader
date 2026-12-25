import type { PrismaClient } from "@/generated/prisma/client";
import { dayShown } from "@/lib/dashboard/day-line";
import { CANDLE_MIN, etParts, session } from "@/lib/worker/schedule";
import { type IngestResult, recorded, type Rejection } from "./ingest";
import { type DateRange, type MarketDataProvider, type QuarterHourInput, quarterHourSchema } from "./types";

// 15-minute candles for the 1D chart on Markets, and nothing else: they have
// their own table, so nothing that picks, scores or trades can read them as
// days. They come along with a quotes run (candlesWithNextQuotes), so they add
// no Claude run, and a problem with them never touches the prices.

const CANDLE_MS = CANDLE_MIN * 60_000;
/** 1D only shows the latest day. A week covers the longest closure, and then some. */
export const KEEP_DAYS = 7;
const BATCH = 500;

/**
 * The candles to ask for now: every finished one of the day on the chart, so
 * any missed while the PC slept come too. Null before the first one is
 * finished, and once the day's last one is saved.
 */
export async function candlesToAsk(db: PrismaClient, now: Date): Promise<DateRange | null> {
  const { start, end } = session(dayShown(now));
  const finished = Math.min(end.getTime(), Math.floor(now.getTime() / CANDLE_MS) * CANDLE_MS);
  if (finished <= start.getTime()) return null;
  if (finished === end.getTime() && (await db.intradayBar.count({ where: { ts: new Date(finished - CANDLE_MS) } })) > 0) return null;
  return { from: start, to: new Date(finished) };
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
    const { end } = session(etParts(window.from).date);
    const rejected: Rejection[] = answer.problems.map((reason) => ({ reason }));
    const valid = new Map<string, QuarterHourInput>();
    for (const item of answer.candles) {
      const parsed = quarterHourSchema.safeParse(item);
      const symbol = typeof item?.symbol === "string" ? item.symbol.slice(0, 12) : undefined;
      if (!parsed.success) {
        rejected.push({ symbol, reason: parsed.error.issues.map((i) => i.message).join("; ") });
      } else if (!asked.has(parsed.data.symbol)) {
        rejected.push({ symbol, reason: "symbol was not requested" });
      } else if (parsed.data.ts < window.from || parsed.data.ts >= end) {
        rejected.push({ symbol, reason: "candle is outside the day's market hours" });
      } else if (parsed.data.ts.getTime() + CANDLE_MS <= now.getTime()) {
        // One still going is left for the next run, when it's finished.
        valid.set(`${parsed.data.symbol} ${parsed.data.ts.getTime()}`, parsed.data);
      }
    }

    // In the first half hour a stock may simply not have one yet.
    if (window.to.getTime() - window.from.getTime() > 2 * CANDLE_MS) {
      const got = new Set([...valid.values()].map((c) => c.symbol));
      if (got.size === 0 && rejected.length === 0) throw new Error("no 15-minute candles came back");
      for (const symbol of symbols) {
        if (!got.has(symbol) && !rejected.some((r) => r.symbol === symbol)) rejected.push({ symbol, reason: "no 15-minute candles returned" });
      }
    }

    // Each run brings the whole day again, so only what's new or changed is written.
    const stored = await db.intradayBar.findMany({ where: { symbol: { in: symbols }, ts: { gte: window.from, lt: end } } });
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
