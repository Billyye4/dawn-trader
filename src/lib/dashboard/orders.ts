import type { PrismaClient } from "@/generated/prisma/client";

// The unknown-order check on Today (docs/research/unattended-orders.md).
// Dawn places no orders before phase 5 and you never trade by hand in the
// agentic account, so any order there that Dawn didn't place is shown until you
// mark it seen. The same orders turn the kill switch on (src/lib/kill-switch.ts).

/** How many unseen orders the banner lists; the count covers the rest. */
const SHOWN = 20;

export interface UnexpectedOrder {
  id: number;
  symbol: string;
  side: string;
  quantity: number | null;
  state: string;
  createdAt: Date;
  placedAgent: string | null;
  agentInitiated: boolean | null;
}

export interface UnexpectedOrders {
  total: number;
  orders: UnexpectedOrder[];
}

/** An order Dawn didn't place that you haven't marked as seen. */
export const UNSEEN_ORDER = { placedByDawn: false, acknowledgedAt: null } as const;

export async function unexpectedOrders(db: PrismaClient): Promise<UnexpectedOrders> {
  const [total, orders] = await Promise.all([
    db.brokerOrder.count({ where: UNSEEN_ORDER }),
    db.brokerOrder.findMany({
      where: UNSEEN_ORDER,
      orderBy: { createdAt: "desc" },
      take: SHOWN,
      select: { id: true, symbol: true, side: true, quantity: true, state: true, createdAt: true, placedAgent: true, agentInitiated: true },
    }),
  ]);
  return { total, orders };
}

/**
 * Who placed an order, in words, from Robinhood's placed_agent and
 * agent_initiated. "user" with agent_initiated means an agent proposed it and
 * someone approved it in the Robinhood app.
 */
export function placedBy(o: { placedAgent: string | null; agentInitiated: boolean | null }): string {
  const agent = o.placedAgent && o.placedAgent !== "user" ? o.placedAgent : null;
  if (agent) return `placed by agent "${agent}"`;
  if (o.agentInitiated) return "started by an agent, approved in the Robinhood app";
  if (o.placedAgent === "user") return "not from an agent";
  return "placed by an unknown source";
}

/** Marks these orders seen. Only unseen orders Dawn didn't place change; returns how many did. */
export async function acknowledgeOrders(db: PrismaClient, ids: number[], now: Date): Promise<number> {
  if (ids.length === 0) return 0;
  const { count } = await db.brokerOrder.updateMany({
    where: { id: { in: ids }, ...UNSEEN_ORDER },
    data: { acknowledgedAt: now },
  });
  return count;
}

export interface ApprovalsReading {
  on: boolean;
  at: Date;
}

/** Robinhood's trade approvals setting at the latest portfolio read that included it. */
export async function approvalsReading(db: PrismaClient, now: Date): Promise<ApprovalsReading | null> {
  const snap = await db.portfolioSnapshot.findFirst({
    where: { ts: { lte: now }, tradeApprovals: { not: null } },
    orderBy: { ts: "desc" },
    select: { ts: true, tradeApprovals: true },
  });
  return snap && snap.tradeApprovals !== null ? { on: snap.tradeApprovals, at: snap.ts } : null;
}
