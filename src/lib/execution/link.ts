import type { Order, Prisma, PrismaClient } from "@/generated/prisma/client";
import type { OrderInput } from "@/lib/ingest/types";

// Matching orders in the account to the ones Dawn sent. Needed when Dawn never
// got a clear answer, and when a refresh sees an order before the answer comes.
// A match has to be the only possible one: with two candidates Dawn links
// neither, so the unknown-order check stops everything instead of guessing.

type Client = PrismaClient | Prisma.TransactionClient;
export type AccountOrder = OrderInput & { type?: string | null; limitCents?: number | null; stopCents?: number | null };

/** The broker's clock may be a little behind this PC's. */
export const CLOCK_SLACK_MS = 60_000;

/** The columns BrokerOrder keeps, whatever else a reading carries. */
export function brokerOrderRow(o: AccountOrder, now: Date, placedByDawn = false): Prisma.BrokerOrderCreateInput {
  return {
    brokerId: o.brokerId, symbol: o.symbol, side: o.side, quantity: o.quantity, state: o.state, createdAt: o.createdAt,
    placedAgent: o.placedAgent, agentInitiated: o.agentInitiated, firstSeenAt: now, lastSeenAt: now, placedByDawn,
  };
}

type Sent = Pick<Order, "key" | "symbol" | "side" | "type" | "quantity" | "limitCents" | "startedAt">;

/** Whether an order's type and prices, as read, could be this order's. What wasn't read rules nothing out. */
export function samePrices(sent: Pick<Order, "type" | "limitCents">, seen: Pick<AccountOrder, "type" | "limitCents" | "stopCents">): boolean {
  if (seen.type && seen.type !== sent.type) return false;
  // A stop has only a stop price, and a limit order only a limit, so the other one gives away a different order.
  const [own, other] = sent.type === "stop" ? [seen.stopCents, seen.limitCents] : [seen.limitCents, seen.stopCents];
  return (own ?? sent.limitCents) === sent.limitCents && (other ?? null) === null;
}

/** Whether an order in the account could be this one of Dawn's. */
export function couldBe(sent: Sent, seen: AccountOrder): boolean {
  // Its own id settles it either way. Whether the rest matches is checked once it's linked (track.ts).
  if (seen.refId) return seen.refId.toLowerCase() === sent.key.toLowerCase();
  return seen.symbol === sent.symbol && seen.side === sent.side && seen.quantity === sent.quantity
    && samePrices(sent, seen)
    // You don't trade by hand in this account, so an order marked as yours alone isn't Dawn's.
    && seen.agentInitiated !== false
    && seen.createdAt.getTime() >= sent.startedAt.getTime() - CLOCK_SLACK_MS;
}

/** The orders in the account that could be this one and that Dawn hasn't recorded before. */
export async function candidates(db: Client, sent: Sent, seen: readonly AccountOrder[]): Promise<AccountOrder[]> {
  const possible = seen.filter((o) => couldBe(sent, o));
  if (possible.length === 0) return [];
  const known = new Set((await db.brokerOrder.findMany({ where: { brokerId: { in: possible.map((o) => o.brokerId) } }, select: { brokerId: true } })).map((o) => o.brokerId));
  return possible.filter((o) => !known.has(o.brokerId));
}

/**
 * Records that an account order is Dawn's. Safe to repeat. Returns false if the order already has a different one.
 * `looked` is false when the broker only said so, and nobody has seen it in the account yet.
 */
export async function link(db: PrismaClient, orderId: number, seen: AccountOrder, now: Date, detail: string, looked = true): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id: orderId, brokerId: null, status: { in: ["sending", "unknown"] } }, data: { brokerId: seen.brokerId, status: "open", ...(looked ? { lastLookAt: now } : {}) },
    });
    await tx.brokerOrder.upsert({ where: { brokerId: seen.brokerId }, create: brokerOrderRow(seen, now, count === 1), update: count === 1 ? { placedByDawn: true } : {} });
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (count === 1) await tx.orderEvent.create({ data: { orderId, at: now, status: "open", filledQty: order.filledQty, detail } });
    return order.brokerId === seen.brokerId;
  });
}

/** Links every order Dawn has no broker id for yet, when exactly one new account order can be it. */
export async function linkOwnOrders(db: PrismaClient, seen: readonly AccountOrder[], now: Date): Promise<void> {
  const waiting = await db.order.findMany({ where: { brokerId: null, status: { in: ["sending", "unknown"] } } });
  for (const order of waiting) {
    const found = await candidates(db, order, seen);
    const contested = found.length === 1 && waiting.some((other) => other.id !== order.id && couldBe(other, found[0]));
    if (found.length === 1 && !contested) await link(db, order.id, found[0], now, "Found in the account.");
  }
}
