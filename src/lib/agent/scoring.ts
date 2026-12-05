import type { PrismaClient } from "@/generated/prisma/client";
import { etParts } from "@/lib/worker/schedule";
export const HORIZONS = [1, 5, 20] as const;

/** SPY is the calendar: missing symbol bars stay pending rather than moving the goalpost. */
export async function scoreSuggestions(db: PrismaClient, now: Date) {
  const boundary = new Date(etParts(now).date + "T00:00:00Z");
  const suggestions = await db.suggestion.findMany({ include: { scores: true, run: true } });
  let written = 0;
  for (const s of suggestions) {
    if (!s.run.benchmark || !s.run.benchmarkPrice || s.priceAtSuggestion <= 0) continue;
    const entryDay = new Date(s.sessionDate + "T00:00:00Z");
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
      const returnPct = (bar.close / s.priceAtSuggestion - 1) * 100;
      const benchmarkReturnPct = (benchmark.close / s.run.benchmarkPrice - 1) * 100;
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
