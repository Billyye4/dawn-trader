import type { PrismaClient } from "@/generated/prisma/client";
import { symbolSchema } from "@/lib/ingest/types";
import { TEST_V2 } from "@/lib/research/universe";

// The watchlist is the set of symbols the worker refreshes and the screen
// considers. Removing a symbol only takes it off the list: its stored bars and
// quotes stay, because past screens and backtests refer to them.

/** The watchlist's size limit. Each symbol adds a little to every refresh, and to what the agent reads. */
export const MAX_WATCHLIST = 50;

export interface WatchlistChange {
  changed: string[];
  unchanged: string[];
  invalid: string[];
}

export interface WatchlistAdd extends WatchlistChange {
  /** Refused: kept unseen for a later research test. */
  heldBack: string[];
  /** The new symbols would pass MAX_WATCHLIST, so none was added. */
  full: boolean;
}

const HELD_BACK: ReadonlySet<string> = new Set(TEST_V2);
export const isHeldBack = (symbol: string): boolean => HELD_BACK.has(symbol);
export const heldBackText = (symbols: readonly string[]) =>
  `${symbols.join(", ")} can't be added: Dawn keeps ${symbols.length === 1 ? "it" : "them"} unseen for a later research test.`;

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

/**
 * Adds symbols, for Markets and the terminal command alike. Stocks held back for
 * research are refused and the rest still go in; going over the limit adds nothing.
 */
export async function addToWatchlist(db: PrismaClient, input: string[]): Promise<WatchlistAdd> {
  const { valid, invalid } = normalizeSymbols(input);
  const heldBack = valid.filter((symbol) => HELD_BACK.has(symbol));
  const allowed = valid.filter((symbol) => !HELD_BACK.has(symbol));
  return db.$transaction(async (tx) => {
    const watched = new Set((await tx.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } })).map((s) => s.symbol));
    const unchanged = allowed.filter((symbol) => watched.has(symbol));
    const changed = allowed.filter((symbol) => !watched.has(symbol));
    if (changed.length > 0 && watched.size + changed.length > MAX_WATCHLIST) {
      return { changed: [], unchanged, invalid, heldBack, full: true };
    }
    for (const symbol of changed) {
      await tx.symbol.upsert({
        where: { symbol },
        create: { symbol, onWatchlist: true },
        update: { onWatchlist: true },
      });
    }
    return { changed, unchanged, invalid, heldBack, full: false };
  });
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
