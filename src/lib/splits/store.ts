import type { Prisma, PrismaClient, StockSplit } from "@/generated/prisma/client";
import { etDate } from "@/lib/et-date";
import { etToUtc } from "@/lib/worker/schedule";
import { combine, comparePast, compareShares, inverse, isSame, NO_SPLIT, sharesAfter, type ClosePair, type PastPrices, type Ratio } from "./ratio";

// Finding and saving stock splits (ARCHITECTURE.md, "Stock splits").
//
// One rule keeps every number straight: the stored daily bars, and whatever
// Dawn writes from now on, are on today's scale. A split flips them in one
// transaction with the row that records it. Whatever was written before that
// row's foundAt is on the old scale, and is never changed: ratioSince says how
// to read it.

type Client = PrismaClient | Prisma.TransactionClient;

export type Proof = "prices" | "shares";

/** One stored or fetched daily close. */
export interface DayClose {
  ts: Date;
  close: number;
}

/** How long past prices may lag behind a split that the share count proved. After that, the prices win. */
export const CATCH_UP_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

/** Every split of these stocks, oldest first. */
export const loadSplits = (db: Client, symbols: string[]): Promise<StockSplit[]> =>
  db.stockSplit.findMany({ where: { symbol: { in: [...new Set(symbols)] } }, orderBy: { id: "asc" } });

/** How to read a number written at `at`: every split of this stock found since, and up to `until`, combined. */
export const ratioSince = (splits: readonly StockSplit[], symbol: string, at: Date, until?: Date): Ratio =>
  splits.filter((s) => s.symbol === symbol && s.foundAt > at && (!until || s.foundAt <= until)).reduce<Ratio>(combine, NO_SPLIT);

export const pairUp = (stored: readonly DayClose[], fetched: readonly DayClose[]): ClosePair[] => {
  const now = new Map(fetched.map((b) => [b.ts.getTime(), b.close]));
  return stored.flatMap((b) => (now.has(b.ts.getTime()) ? [{ before: b.close, after: now.get(b.ts.getTime())! }] : []));
};

/** Thrown inside the transaction to undo it. */
class NotNow extends Error {}

/**
 * Saves a split and moves the stock's stored bars to the new scale, or does
 * neither. `stored` are the closes that proved it: if they aren't what's stored
 * any more, the other process saved this split first. Returns false then, and
 * while an order in this stock is unfinished, since nobody knows its scale. A
 * stop the broker still holds is marked to be cancelled, so the next try works
 * and a new one takes its place on the new scale.
 */
export async function saveSplit(db: PrismaClient, symbol: string, ratio: Ratio, proof: Proof, stored: readonly DayClose[], now: Date): Promise<boolean> {
  if (stored.length === 0) return false;
  const { num, den } = ratio;
  let inTheWay = false;
  try {
    await db.$transaction(async (tx) => {
      // The write comes first, so it holds the database's write lock while the rest is read.
      await tx.stockSplit.create({ data: { symbol, num, den, foundAt: now, proof } });
      inTheWay = (await tx.order.count({ where: { symbol, finishedAt: null } })) > 0;
      if (inTheWay) throw new NotNow();
      const current = await tx.bar.findMany({ where: { symbol, interval: "day", ts: { in: stored.map((b) => b.ts) } }, select: { ts: true, close: true } });
      const same = pairUp(stored, current);
      if (same.length !== stored.length || same.some((p) => p.before !== p.after)) throw new NotNow();
      const price = { multiply: den / num };
      await tx.bar.updateMany({ where: { symbol }, data: { open: price, high: price, low: price, close: price, volume: { multiply: num / den } } });
      // The charts' 15-minute candles are simply fetched again, on the new scale.
      await tx.intradayBar.deleteMany({ where: { symbol } });
      // The last look compared a price with levels that no longer apply.
      await tx.exitCheck.updateMany({ where: { entry: { symbol } }, data: { lastCents: null, dueSince: null, rule: null, detail: null, updatedAt: now } });
    });
  } catch (error) {
    if (!(error instanceof NotNow)) throw error;
    if (inTheWay) await endStops(db, symbol, now);
    return false;
  }
  return true;
}

/** Marks a stock's stops to be cancelled by the order process, unless another order has to finish first. */
async function endStops(db: PrismaClient, symbol: string, now: Date): Promise<void> {
  const stops = { type: "stop", status: "open" };
  if ((await db.order.count({ where: { symbol, finishedAt: null, NOT: stops } })) > 0) return;
  await db.order.updateMany({ where: { symbol, ...stops, cancelReason: null }, data: { cancelReason: "This stock split.", cancelAt: now } });
}

/**
 * Past prices as they are now, against the stored ones. After a split that only
 * the share count proved, the broker's history can still be on the old scale
 * for a while: that's "behind", not a second split back.
 */
export async function readPast(db: Client, symbol: string, stored: readonly DayClose[], fetched: readonly DayClose[], now: Date): Promise<PastPrices | { kind: "behind" }> {
  const past = comparePast(pairUp(stored, fetched));
  if (past.kind !== "split") return past;
  const last = await db.stockSplit.findFirst({ where: { symbol }, orderBy: { id: "desc" } });
  const waiting = last?.proof === "shares" && now.getTime() - last.foundAt.getTime() < CATCH_UP_DAYS * DAY_MS;
  return waiting && isSame(past.ratio, inverse(last)) ? { kind: "behind" } : past;
}

/** The newest stored daily closes of a stock, oldest first. */
export async function storedCloses(db: Client, symbol: string, take = 15): Promise<DayClose[]> {
  return (await db.bar.findMany({ where: { symbol, interval: "day" }, select: { ts: true, close: true }, orderBy: { ts: "desc" }, take })).reverse();
}

/** What a broker reading says about splits. */
export type SplitSign =
  | { kind: "none" }
  /** A split Dawn hasn't saved yet, with the closes that saveSplit checks again. */
  | { kind: "split"; ratio: Ratio; proof: Proof; stored: DayClose[] }
  /** The signs disagree, or there's nothing to compare. */
  | { kind: "unclear"; detail: string };

export interface AccountReading {
  last: number;
  closes: readonly DayClose[];
  positions: readonly { symbol: string; quantity: number }[];
  orders: readonly { brokerId?: string; symbol: string; side: string; createdAt: Date; filledQuantity: number }[];
}

/** A price this many times yesterday's close, with no split to explain it, might be a reverse split. The smallest is 1-for-2. */
export const JUMP = 1.5;

/**
 * Looks for a split in a price, history and account that were read together.
 * Past prices come first. If they haven't changed, the share count can prove a
 * split when no order explains it.
 */
export async function lookForSplit(db: Client, symbol: string, reading: AccountReading, now: Date): Promise<SplitSign> {
  const stored = await storedCloses(db, symbol);
  const past = await readPast(db, symbol, stored, reading.closes, now);
  if (past.kind === "split") return { kind: "split", ratio: past.ratio, proof: "prices", stored };
  if (past.kind === "odd") return { kind: "unclear", detail: "This stock's past prices changed in a way no split explains, so Dawn can't tell what its price means." };

  // The account as it was before today, moved to today's scale, plus what has traded since.
  const before = await db.portfolioSnapshot.findFirst({ where: { ts: { lt: etToUtc(etDate(now), 0) } }, orderBy: { ts: "desc" }, include: { positions: { where: { symbol } } } });
  const had = before?.positions[0]?.quantity ?? 0;
  const close = stored.at(-1)?.close;
  if (before && had > 0) {
    const scaled = sharesAfter(had, ratioSince(await loadSplits(db, [symbol]), symbol, before.ts));
    // A stop can be placed days before it sells.
    const soldSince = new Set((await db.order.findMany({
      where: { symbol, type: "stop", startedAt: { lt: before.ts }, OR: [{ finishedAt: null }, { finishedAt: { gte: before.ts } }] }, select: { brokerId: true },
    })).map((o) => o.brokerId));
    const traded = reading.orders.filter((o) => o.symbol === symbol && o.filledQuantity > 0 && (o.createdAt >= before.ts || (o.brokerId !== undefined && soldSince.has(o.brokerId))));
    const expected = traded.reduce((sum, o) => sum + (o.side === "buy" ? 1 : -1) * o.filledQuantity, scaled);
    const has = reading.positions.filter((p) => p.symbol === symbol).reduce((sum, p) => sum + p.quantity, 0);
    if (Math.abs(has - expected) > 1e-6 * Math.max(1, expected)) {
      const ratio = traded.length === 0 && close !== undefined ? compareShares(scaled, has, close, reading.last) : null;
      if (ratio) return { kind: "split", ratio, proof: "shares", stored };
      return { kind: "unclear", detail: "The account's share count changed without an order, so this may be a stock split Dawn can't confirm yet." };
    }
  }
  if (past.kind === "unknown") return { kind: "unclear", detail: "Dawn couldn't compare this stock's past prices, so it can't rule out a stock split." };
  if (close !== undefined && reading.last > close * JUMP) return { kind: "unclear", detail: "The price jumped so far that this may be a reverse stock split Dawn can't confirm yet." };
  return { kind: "none" };
}

/** Whether a stock split after `at`, which makes prices written then unusable for a new order. */
export const splitAfter = async (db: Client, symbol: string, at: Date): Promise<boolean> =>
  (await db.stockSplit.count({ where: { symbol, foundAt: { gte: at } } })) > 0;

/** Why a pick from before a split can't become an order. */
export const OLD_SCALE = "This stock split after the pick was made, so its stop and target no longer fit. The next agent run uses the new prices.";
