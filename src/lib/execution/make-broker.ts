import type { PrismaClient } from "@/generated/prisma/client";
import { isDemoDatabase } from "@/lib/env";
import { storedCloses, type DayClose } from "@/lib/splits/store";
import type { OrderToSend } from "./broker";
import { PretendBroker, type Behaviour } from "./pretend-broker";

// The one place that decides whether orders can go anywhere. Only a demo
// database gets a broker, and it's a pretend one. On any other database there
// is none, so the order loop never starts and nothing is ever sent.
//
// A real broker needs its own plan first: the real order tools (which the
// Claude bridge refuses and your settings deny), and one very small first
// trade. See docs/research/unattended-orders.md.

export const canSendOrders = (env: { DATABASE_URL: string }): boolean => isDemoDatabase(env.DATABASE_URL);

export function makeOrderBroker(db: PrismaClient, env: { DATABASE_URL: string }, behave?: (order: OrderToSend) => Behaviour): PretendBroker | null {
  if (!canSendOrders(env)) return null;
  let start: Promise<Awaited<ReturnType<typeof account>>> | null = null;
  const history = new Map<string, Promise<DayClose[]>>();
  const account = async () => {
    const snap = await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } });
    if (!snap) throw new Error("The demo account has no reading yet.");
    return {
      accountValue: snap.accountValue, cash: snap.cash, buyingPower: snap.buyingPower, tradeApprovals: snap.tradeApprovals ?? false,
      positions: snap.positions.map(({ symbol, quantity, avgCost, marketValue }) => ({ symbol, quantity, avgCost, marketValue })),
    };
  };
  return new PretendBroker({
    behave,
    holdsStops: true,
    // Read once: the pretend broker adds its own fills on top, and saves them as new readings.
    account: () => (start ??= account()),
    // Read once as well, so a split in the pretend broker's prices stays different from what Dawn has stored.
    closes: (symbol) => {
      if (!history.has(symbol)) history.set(symbol, storedCloses(db, symbol));
      return history.get(symbol)!;
    },
    quote: async (symbol) => {
      const q = await db.quote.findFirst({ where: { symbol }, orderBy: { ts: "desc" } });
      return q && { last: q.last, bid: q.bid, ask: q.ask, previousClose: q.previousClose };
    },
  });
}
