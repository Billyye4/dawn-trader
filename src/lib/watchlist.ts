import type { PrismaClient } from "@/generated/prisma/client";
import { symbolSchema } from "@/lib/ingest/types";

// The watchlist is the set of symbols the worker refreshes and the screen
// considers. Removing a symbol only takes it off the list: its stored bars and
// quotes stay, because past screens and backtests refer to them.

/** The watchlist's size limit on the Markets screen. Each symbol adds a little to every quote refresh. */
export const MAX_WATCHLIST = 50;

export interface WatchlistChange {
  changed: string[];
  unchanged: string[];
  invalid: string[];
}

/** Upper-cases and validates symbols; returns the valid ones and the rejects. */
export function normalizeSymbols(input: string[]): { valid: string[]; invalid: string[] } {
  const valid = new Set<string>();
  const invalid: string[] = [];
  for (const raw of input.flatMap((s) => s.split(/[\s,]+/)).filter(Boolean)) {
    const symbol = raw.trim().toUpperCase();
    if (symbolSchema.safeParse(symbol).success) valid.add(symbol);
    else invalid.push(raw);
  }
  return { valid: [...valid], invalid };
}

export async function addToWatchlist(db: PrismaClient, input: string[]): Promise<WatchlistChange> {
  const { valid, invalid } = normalizeSymbols(input);
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const symbol of valid) {
    const existing = await db.symbol.findUnique({ where: { symbol } });
    if (existing?.onWatchlist) {
      unchanged.push(symbol);
      continue;
    }
    await db.symbol.upsert({
      where: { symbol },
      create: { symbol, onWatchlist: true },
      update: { onWatchlist: true },
    });
    changed.push(symbol);
  }
  return { changed, unchanged, invalid };
}

export async function removeFromWatchlist(db: PrismaClient, input: string[]): Promise<WatchlistChange> {
  const { valid, invalid } = normalizeSymbols(input);
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const symbol of valid) {
    const { count } = await db.symbol.updateMany({
      where: { symbol, onWatchlist: true },
      data: { onWatchlist: false },
    });
    (count > 0 ? changed : unchanged).push(symbol);
  }
  return { changed, unchanged, invalid };
}

export async function listWatchlist(db: PrismaClient): Promise<{ symbol: string; bars: number; lastBar: Date | null }[]> {
  const symbols = await db.symbol.findMany({ where: { onWatchlist: true }, orderBy: { symbol: "asc" } });
  return Promise.all(
    symbols.map(async ({ symbol }) => {
      const agg = await db.bar.aggregate({ where: { symbol, interval: "day" }, _count: true, _max: { ts: true } });
      return { symbol, bars: agg._count, lastBar: agg._max.ts };
    }),
  );
}
