import type { Order, PrismaClient } from "@/generated/prisma/client";
import { turnOn } from "@/lib/kill-switch";
import { canFollow, isFinished, isOrderStatus, type OrderStatus } from "./state";

// Writing what happened to an order. Every change goes through advance(), which
// only applies if the order is still as it was read, so two passes can't both
// act on one order.

export interface Change {
  status: OrderStatus;
  filledQty?: number;
  avgFillPrice?: number | null;
  detail: string;
}

/** Applies a change and records it. Returns false when the order moved on in the meantime. */
export async function advance(db: PrismaClient, order: Order, change: Change, now: Date): Promise<boolean> {
  const from = order.status;
  if (!isOrderStatus(from) || (from !== change.status && !canFollow(from, change.status)) || (from === change.status && isFinished(from))) {
    throw new Error(`An order can't go from ${from} to ${change.status}.`);
  }
  const filledQty = change.filledQty ?? order.filledQty;
  return db.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id: order.id, status: from, filledQty: order.filledQty },
      data: {
        status: change.status, filledQty,
        ...(change.avgFillPrice === undefined ? {} : { avgFillPrice: change.avgFillPrice }),
        ...(isFinished(change.status) ? { finishedAt: now } : {}),
      },
    });
    if (count === 1) await tx.orderEvent.create({ data: { orderId: order.id, at: now, status: change.status, filledQty, detail: change.detail } });
    return count === 1;
  });
}

/** Adds a line to an order's history, unless it's the line already there. */
export async function note(db: PrismaClient, orderId: number, detail: string, now: Date): Promise<void> {
  const last = await db.orderEvent.findFirst({ where: { orderId }, orderBy: { id: "desc" } });
  if (last?.detail === detail) return;
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  await db.orderEvent.create({ data: { orderId, at: now, status: order.status, filledQty: order.filledQty, detail } });
}

/** Something happened that shouldn't have: the kill switch goes on, then the reason is saved. */
export async function stopForProblem(db: PrismaClient, orderId: number, detail: string, now: Date): Promise<void> {
  // The switch first, so a failure to save the reason can't leave Dawn running.
  await turnOn(db, "order-problem", now);
  // The time only moves when the problem changes, so one problem makes one alert.
  await db.order.updateMany({ where: { id: orderId, OR: [{ problem: null }, { problem: { not: detail } }] }, data: { problem: detail, problemAt: now } });
  await note(db, orderId, detail, now);
}
