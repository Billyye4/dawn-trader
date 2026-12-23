import type { PrismaClient } from "@/generated/prisma/client";

// Which stocks need daily prices because of your picks. They don't join the
// watchlist, so the screen, the agent and the quotes never see them.

const DAY_MS = 86_400_000;
/** Calendar days that surely hold PICKS_V1's `longDays` trading days, plus the wait for a pick or a sale to start. */
const FOLLOW_DAYS = 110;
/** And the days before a pick that say how much a stock moves. */
export const BEFORE_DAYS = 100;

/** A one-day change this large, up or down, might be a stock split. A 3-for-2 split is a fall to 0.67. */
const JUMP = 0.7;

const stocksOf = (pick: { symbol: string; watched: unknown }): string[] =>
  [pick.symbol, ...(Array.isArray(pick.watched) ? pick.watched.filter((s): s is string => typeof s === "string") : [])];

/** Picks that still need new prices: young ones, and ones sold lately. */
const following = (db: PrismaClient, now: Date) => {
  const since = new Date(now.getTime() - FOLLOW_DAYS * DAY_MS);
  return db.myPick.findMany({
    where: { withdrawnAt: null, OR: [{ createdAt: { gte: since } }, { soldAt: { gte: since } }] },
    select: { symbol: true, watched: true }, orderBy: { id: "asc" },
  });
};

/**
 * Every stock those picks are scored on: the picks, and the stocks on the
 * watchlist when each was made, since one taken off it since then may still be
 * a comparison.
 */
export async function pickSymbols(db: PrismaClient, now: Date): Promise<string[]> {
  return [...new Set((await following(db, now)).flatMap(stocksOf))];
}

export interface FetchedBar { ts: Date; close: number; fetchedAt: Date }

/**
 * Whether a split could have made these two neighbouring bars disagree.
 * Robinhood adjusts its whole history for a split, but Dawn only fetches the
 * last two weeks again, so older stored prices keep the old scale. Bars fetched
 * together share one scale, so a jump between them is real.
 */
export const maybeSplit = (a: FetchedBar, b: FetchedBar): boolean =>
  a.fetchedAt.getTime() !== b.fetchedAt.getTime() && (b.close / a.close <= JUMP || a.close / b.close <= JUMP);

/**
 * Stocks whose stored prices jump that way, with the date to fetch them again
 * from. That's before the stock's first pick, however old, so finished scores
 * keep one scale too.
 */
export async function splitSuspects(db: PrismaClient): Promise<Map<string, Date>> {
  const from = new Map<string, number>();
  for (const pick of await db.myPick.findMany({ where: { withdrawnAt: null }, select: { symbol: true, watched: true, createdAt: true } })) {
    const start = pick.createdAt.getTime() - BEFORE_DAYS * DAY_MS;
    for (const symbol of stocksOf(pick)) from.set(symbol, Math.min(start, from.get(symbol) ?? Infinity));
  }
  if (from.size === 0) return new Map();
  const bars = await db.bar.findMany({
    where: { symbol: { in: [...from.keys()] }, interval: "day", ts: { gte: new Date(Math.min(...from.values())) } },
    select: { symbol: true, ts: true, close: true, fetchedAt: true }, orderBy: [{ symbol: "asc" }, { ts: "asc" }],
  });
  const out = new Map<string, Date>();
  bars.forEach((b, i) => {
    const before = bars[i - 1], start = from.get(b.symbol)!;
    if (before?.symbol === b.symbol && before.ts.getTime() >= start && maybeSplit(before, b)) out.set(b.symbol, new Date(start));
  });
  return out;
}
