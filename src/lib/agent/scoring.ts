import type { PrismaClient } from "@/generated/prisma/client";
import { etDate } from "@/lib/et-date";
import { sharesAfter } from "@/lib/splits/ratio";
import { loadSplits, ratioSince } from "@/lib/splits/store";
import { etParts } from "@/lib/worker/schedule";
export const HORIZONS = [1, 5, 20] as const;

/** A price this far from its own day's close, with a split since, was probably read on the other side of that split. */
const OFF_SCALE = 0.25;

/**
 * A price written at `at`, on the scale of today's stored bars, or null when a
 * stock split makes that uncertain. On the day a split was found, a price from
 * before the open can be on either scale.
 */
async function priceToday(db: PrismaClient, symbol: string, price: number, at: Date, day: Date): Promise<number | null> {
  const splits = await loadSplits(db, [symbol]);
  if (splits.some(s => etDate(s.foundAt) === etDate(at))) return null;
  if (!splits.some(s => s.foundAt > at)) return price;
  // One new share for each part of an old one: prices move the opposite way from share counts.
  const { num, den } = ratioSince(splits, symbol, at);
  const today = sharesAfter(price, { num: den, den: num });
  const bar = await db.bar.findUnique({ where: { symbol_interval_ts: { symbol, interval: "day", ts: day } }, select: { close: true } });
  return bar && Math.abs(today / bar.close - 1) > OFF_SCALE ? null : today;
}

/** SPY is the calendar: missing symbol bars stay pending rather than moving the goalpost. */
export async function scoreSuggestions(db: PrismaClient, now: Date) {
  const boundary = new Date(etParts(now).date + "T00:00:00Z");
  const suggestions = await db.suggestion.findMany({ include: { scores: true, run: true } });
  let written = 0;
  for (const s of suggestions) {
    if (!s.run.benchmark || !s.run.benchmarkPrice || s.priceAtSuggestion <= 0) continue;
    const entryDay = new Date(s.sessionDate + "T00:00:00Z");
    const price = await priceToday(db, s.symbol, s.priceAtSuggestion, s.createdAt, entryDay);
    const benchmarkPrice = await priceToday(db, s.run.benchmark, s.run.benchmarkPrice, s.createdAt, entryDay);
    if (price === null || benchmarkPrice === null) continue;
    const benchmarkBars = await db.bar.findMany({
      where: { symbol: s.run.benchmark, interval: "day", ts: { gt: entryDay, lt: boundary } },
      orderBy: { ts: "asc" }, take: 20,
    });
    for (const days of HORIZONS) {
      if (s.scores.some(score => score.horizonDays === days)) continue;
      const benchmark = benchmarkBars[days - 1];
      if (!benchmark) continue;
      const bar = await db.bar.findUnique({ where: { symbol_interval_ts: { symbol: s.symbol, interval: "day", ts: benchmark.ts } } });
      if (!bar) continue;
      const returnPct = (bar.close / price - 1) * 100;
      const benchmarkReturnPct = (benchmark.close / benchmarkPrice - 1) * 100;
      await db.suggestionScore.upsert({
        where: { suggestionId_horizonDays: { suggestionId: s.id, horizonDays: days } },
        create: { suggestionId: s.id, horizonDays: days, returnPct, benchmarkReturnPct,
          excessReturnPct: returnPct - benchmarkReturnPct, observedAt: benchmark.ts, computedAt: now },
        update: {},
      });
      written++;
    }
  }
  return written;
}
