import type { PrismaClient } from "@/generated/prisma/client";
import { isDemoDatabase } from "@/lib/env";
import { etDate } from "@/lib/et-date";
import type { Ratio } from "@/lib/splits/ratio";

// Prices that move, for the demo's exit monitor. Two stocks "bought" days ago
// head for their stop and their target, a third has been held for over 20
// trading days and is sold for that alone, a fourth splits 2-for-1 and isn't
// sold, and the sample buy dips under its stop
// right after it fills, to show that it isn't sold on the day it was bought.
// Only a demo database ever gets these made-up prices.

const DAY_MS = 86_400_000;
const SECOND = 1000;

/** Where each stock starts and ends up, as a share of its price when the demo was built. */
const MOVES = {
  AURORA: { boughtDaysAgo: 9, stop: 0.97, target: 1.08, end: 0.965, startAfter: 45 * SECOND, takes: 45 * SECOND },
  LANTRN: { boughtDaysAgo: 6, stop: 0.94, target: 1.03, end: 1.035, startAfter: 75 * SECOND, takes: 60 * SECOND },
  // 35 days hold at least 21 trading days, whatever the holidays. Its price stays between its levels.
  MERIDN: { boughtDaysAgo: 35, stop: 0.9, target: 1.1, end: 1, startAfter: 0, takes: SECOND },
  // Its price halves in one step, far below its stop, because the stock splits (SPLITS).
  HALCYN: { boughtDaysAgo: 4, stop: 0.95, target: 1.075, end: 1, startAfter: 0, takes: SECOND },
} as const;
/** The approvable pick that fills (agent-seed.ts). Its stop is 4% down, and twice that would count as severe. */
const DIPS = { symbol: "GRANIT", end: 0.95, startAfter: 20 * SECOND, takes: 30 * SECOND };

/** The holding that splits, and when. */
const SPLITS = { symbol: "HALCYN", ratio: { num: 2, den: 1 }, after: 100 * SECOND };

const cents = (n: number) => Math.round(n * 100);

/** Buys Dawn "made" earlier, for four of the demo account's holdings. */
export async function seedDemoEntries(db: PrismaClient, now: Date): Promise<void> {
  const snapshot = await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } });
  for (const [symbol, move] of Object.entries(MOVES)) {
    const position = snapshot?.positions.find((p) => p.symbol === symbol);
    const quote = await db.quote.findFirst({ where: { symbol }, orderBy: { ts: "desc" } });
    if (!position || !quote) continue;
    const at = new Date(now.getTime() - move.boughtDaysAgo * DAY_MS);
    const price = position.avgCost ?? quote.last;
    const order = await db.order.create({ data: {
      key: `demo-buy-${symbol}`, symbol, side: "buy", quantity: position.quantity, limitCents: cents(price), stopCents: cents(quote.last * move.stop), targetCents: cents(quote.last * move.target),
      switchId: 0, status: "filled", startedAt: at, cancelAfter: at, finishedAt: at, filledQty: position.quantity, avgFillPrice: price,
    } });
    await db.orderEvent.create({ data: { orderId: order.id, at, status: "filled", filledQty: order.quantity, detail: "Demo: bought before the demo started." } });
  }
}

/** How far along a move is, 0 to 1. */
const along = (since: number, { startAfter, takes }: { startAfter: number; takes: number }) => Math.min(1, Math.max(0, (since - startAfter) / takes));

/** Moves the demo's prices one step, as of `now`. Returns a function to call before each pass. `tell` lets the pretend broker know of a split. */
export function demoMarket(db: PrismaClient, env: { DATABASE_URL: string }, started: Date, tell: (symbol: string, ratio: Ratio) => void): (now: Date) => Promise<void> {
  const from = new Map<string, number>();
  let split = false;
  const set = async (symbol: string, factor: number, now: Date) => {
    const quote = await db.quote.findFirst({ where: { symbol }, orderBy: { ts: "desc" } });
    if (!quote) return;
    if (!from.has(symbol)) from.set(symbol, quote.last);
    const last = cents(from.get(symbol)! * factor) / 100;
    if (last === quote.last || now <= quote.ts) return;
    await db.quote.create({ data: { symbol, ts: now, last, bid: cents(last - 0.01) / 100, ask: cents(last + 0.01) / 100, previousClose: quote.previousClose, fetchedAt: now } });
  };
  return async (now) => {
    if (!isDemoDatabase(env.DATABASE_URL)) return;
    const { symbol: splitting, ratio, after } = SPLITS;
    // After a restart the split is already in the database, and in the price.
    if (!split && now.getTime() - started.getTime() >= after && (await db.stockSplit.count({ where: { symbol: splitting } })) === 0) {
      tell(splitting, ratio);
      split = true;
    }
    for (const [symbol, move] of Object.entries(MOVES)) {
      await set(symbol, (1 + (move.end - 1) * along(now.getTime() - started.getTime(), move)) * (split && symbol === splitting ? ratio.den / ratio.num : 1), now);
    }
    const bought = await db.order.findFirst({ where: { symbol: DIPS.symbol, side: "buy", status: "filled" }, orderBy: { id: "desc" } });
    if (bought?.finishedAt && etDate(bought.startedAt) === etDate(now)) await set(DIPS.symbol, 1 + (DIPS.end - 1) * along(now.getTime() - bought.finishedAt.getTime(), DIPS), now);
  };
}
