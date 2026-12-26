import type { Order, Prisma, PrismaClient } from "@/generated/prisma/client";
import { priceAfter } from "@/lib/splits/ratio";
import { loadSplits, ratioSince } from "@/lib/splits/store";
import { entryCents, symbolsToSell } from "./entries";

// What Dawn's own orders use up, for the checklist's limits: how many buys,
// how much they're worth, and which stocks they're in; and what its sales lost.
// Sales never use up the limits on orders, which are there to limit buying.
//
// An order Dawn isn't sure about counts as if it went through. Where the
// account reading may or may not include an order already, it's counted here
// too: counting twice can only block an order, never let one through.

type Client = PrismaClient | Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60_000;
const TEN_MINUTES_MS = 10 * 60_000;

/** A stop the broker holds isn't an order under way: it only sells if the price falls. */
export const NOT_A_HELD_STOP = { NOT: { type: "stop", status: "open" } } satisfies Prisma.OrderWhereInput;

export interface OwnOrders {
  /** Orders started in the last 24 hours, whatever became of them, and any unfinished one. */
  last24h: number;
  last10m: number;
  /** What those could cost or did cost: the full order while it's unfinished, only the filled shares after. */
  value24hCents: number;
  /** Bought or being bought, and maybe not in the account reading yet. */
  uncounted: { symbol: string; quantity: number; valueCents: number }[];
  /** Stocks with an unfinished order, either way, or that Dawn is about to sell. */
  unfinished: string[];
  /** Stocks with an unfinished order, or shares bought by an order started since `dayStart`. */
  boughtSince: string[];
}

/** `readingAt` is when the account was read; `except` leaves out one suggestion's own order. */
export async function ownOrders(db: Client, now: Date, readingAt: Date, dayStart: Date, except?: number): Promise<OwnOrders> {
  const selling = await db.order.findMany({ where: { side: "sell", finishedAt: null, ...NOT_A_HELD_STOP }, select: { symbol: true } });
  const rows = await db.order.findMany({
    where: {
      side: "buy",
      ...(except === undefined ? {} : { suggestionId: { not: except } }),
      OR: [{ finishedAt: null }, { startedAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } }],
    },
    orderBy: { id: "asc" },
  });
  const last10m = rows.filter((o) => now.getTime() - o.startedAt.getTime() < TEN_MINUTES_MS);
  const last24h = rows.filter((o) => o.finishedAt === null || now.getTime() - o.startedAt.getTime() < DAY_MS);
  // Shares this order bought, or still could.
  const possible = (o: (typeof rows)[number]) => (o.finishedAt === null ? o.quantity : o.filledQty);
  const unique = (symbols: string[]) => [...new Set(symbols)].sort();
  return {
    last24h: last24h.length,
    last10m: last10m.length,
    value24hCents: last24h.reduce((sum, o) => sum + possible(o) * o.limitCents, 0),
    uncounted: rows
      .filter((o) => possible(o) > 0 && (o.finishedAt === null || o.finishedAt >= readingAt))
      .map((o) => ({ symbol: o.symbol, quantity: possible(o), valueCents: possible(o) * o.limitCents })),
    unfinished: unique([...rows.filter((o) => o.finishedAt === null), ...selling].map((o) => o.symbol).concat(await symbolsToSell(db))),
    boughtSince: unique(rows.filter((o) => o.finishedAt === null || (o.filledQty > 0 && o.startedAt >= dayStart)).map((o) => o.symbol)),
  };
}

export interface OwnSales {
  /** Losses from sales in the last 24 hours, in cents. A gain elsewhere doesn't make them smaller. */
  lost24hCents: number;
  /** Stocks sold at a loss in the last 30 days. */
  soldAtLoss30d: string[];
  /** Stocks with shares sold since `dayStart`. */
  soldSince: string[];
}

/** What Dawn's sales mean for the next buy. */
export async function ownSales(db: Client, now: Date, dayStart: Date): Promise<OwnSales> {
  const rows = await db.order.findMany({
    // By when it finished: a stop can be weeks old when it sells.
    where: { side: "sell", filledQty: { gt: 0 }, OR: [{ finishedAt: null }, { finishedAt: { gte: new Date(now.getTime() - 31 * DAY_MS) } }] }, include: { entry: true }, orderBy: { id: "asc" },
  });
  const splits = rows.length === 0 ? [] : await loadSplits(db, rows.map((r) => r.symbol));
  // What a share cost, on the sale's scale: a split between them isn't a loss.
  const cost = (entry: Order, sale: Order) => priceAfter(entryCents(entry), ratioSince(splits, sale.symbol, entry.startedAt, sale.startedAt));
  const sales = rows.map((sale) => ({
    symbol: sale.symbol,
    at: sale.finishedAt ?? now,
    // The broker's own price once it's known, else the least a limit sale can have got. A stop has no least price:
    // its trigger is the best guess there is.
    lossCents: sale.entry ? (cost(sale.entry, sale) - entryCents(sale)) * sale.filledQty : 0, // below zero for a gain
  }));
  const within = (days: number) => sales.filter((s) => s.lossCents > 0 && now.getTime() - s.at.getTime() < days * DAY_MS);
  const unique = (symbols: string[]) => [...new Set(symbols)].sort();
  return {
    lost24hCents: within(1).reduce((sum, s) => sum + s.lossCents, 0),
    soldAtLoss30d: unique(within(30).map((s) => s.symbol)),
    soldSince: unique(sales.filter((s) => s.at >= dayStart).map((s) => s.symbol)),
  };
}
