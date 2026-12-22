import type { Prisma, PrismaClient } from "@/generated/prisma/client";

// What Dawn's own orders use up, for the checklist's limits: how many orders,
// how much they're worth, and which stocks they're in.
//
// An order Dawn isn't sure about counts as if it went through. Where the
// account reading may or may not include an order already, it's counted here
// too: counting twice can only block an order, never let one through.

type Client = PrismaClient | Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60_000;
const TEN_MINUTES_MS = 10 * 60_000;

export interface OwnOrders {
  /** Orders started in the last 24 hours, whatever became of them, and any unfinished one. */
  last24h: number;
  last10m: number;
  /** What those could cost or did cost: the full order while it's unfinished, only the filled shares after. */
  value24hCents: number;
  /** Bought or being bought, and maybe not in the account reading yet. */
  uncounted: { symbol: string; quantity: number; valueCents: number }[];
  /** Stocks with an unfinished order. */
  unfinished: string[];
  /** Stocks with an unfinished order, or shares bought by an order started since `dayStart`. */
  boughtSince: string[];
}

/** `readingAt` is when the account was read; `except` leaves out one suggestion's own order. */
export async function ownOrders(db: Client, now: Date, readingAt: Date, dayStart: Date, except?: number): Promise<OwnOrders> {
  const rows = await db.order.findMany({
    where: {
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
    unfinished: unique(rows.filter((o) => o.finishedAt === null).map((o) => o.symbol)),
    boughtSince: unique(rows.filter((o) => o.finishedAt === null || (o.filledQty > 0 && o.startedAt >= dayStart)).map((o) => o.symbol)),
  };
}
