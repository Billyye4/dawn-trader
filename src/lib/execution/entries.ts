import type { ExitCheck, Order, Prisma, PrismaClient } from "@/generated/prisma/client";

// The shares Dawn bought and still has: each filled buy, less what its sales
// sold. Only these can ever be sold. Shares that were in the account before, or
// that you bought yourself, have no row here, so Dawn leaves them alone.

type Client = PrismaClient | Prisma.TransactionClient;

export interface OpenEntry {
  /** The buy. Its stop and target are the ones you approved. */
  entry: Order;
  sales: Order[];
  /** Shares bought and not sold yet. */
  remaining: number;
  check: ExitCheck | null;
}

const total = (orders: readonly Order[]) => orders.reduce((sum, o) => sum + o.filledQty, 0);

/** Every buy with shares left, oldest first. */
export async function openEntries(db: Client): Promise<OpenEntry[]> {
  const rows = await db.order.findMany({
    where: { side: "buy", filledQty: { gt: 0 } }, orderBy: { id: "asc" }, include: { sales: { orderBy: { id: "asc" } }, exitCheck: true },
  });
  return rows.flatMap(({ sales, exitCheck, ...entry }) => {
    const remaining = entry.filledQty - total(sales);
    return remaining > 0 ? [{ entry, sales, remaining, check: exitCheck }] : [];
  });
}

/** What a share cost, in cents. The limit is the most it can have been, if the broker never said. */
export const entryCents = (entry: Pick<Order, "avgFillPrice" | "limitCents">): number =>
  entry.avgFillPrice === null ? entry.limitCents : Math.round(entry.avgFillPrice * 100);

/** The stocks Dawn is trying to sell right now, or should be. */
export async function symbolsToSell(db: Client): Promise<string[]> {
  return [...new Set((await openEntries(db)).filter((e) => e.check?.dueSince).map((e) => e.entry.symbol))];
}
