import type { Order, Prisma, PrismaClient } from "@/generated/prisma/client";
import { placedSchema, previewDifference, pricesOf, previewSchema, type OrderBroker, type OrderToSend } from "./broker";
import { link } from "./link";
import { advance, stopForProblem } from "./record";

// The last steps of sending any order, a buy (send.ts) or a sale (exits.ts):
// compare the broker's preview, write the order down as "sending", send it once.

/** From reading the price to sending. The order's price limit holds either way. */
export const MAX_SEND_MS = 60_000;
/** An account reading older than this isn't "now". */
export const MAX_READING_AGE_MS = 60_000;
const MINUTE = 60_000;

/** Each minute for the first 5 tries, then every 5 minutes. */
export const retryWaitMs = (tries: number): number => (tries <= 0 ? 0 : tries <= 5 ? MINUTE : 5 * MINUTE);

/** Thrown inside writeDown's check when the order shouldn't exist after all. */
export class Gone extends Error {}

/**
 * "unread" can be tried again. "hold" means the broker wants your approval or has a warning, so it isn't sent for now.
 * "different" means the broker understood another order, so everything should stop.
 */
export type PreviewCheck = { kind: "same" } | { kind: "unread" } | { kind: "hold"; rule: string; detail: string } | { kind: "different"; what: string | null };

/** Whether the broker reads the order the way Dawn wrote it. `what` is null when its answer made no sense. */
export async function checkPreview(broker: OrderBroker, order: OrderToSend): Promise<PreviewCheck> {
  let answer: unknown;
  try {
    answer = await broker.preview(order);
  } catch {
    return { kind: "unread" };
  }
  const preview = previewSchema.safeParse(answer);
  if (!preview.success) return { kind: "different", what: null };
  const what = previewDifference(order, preview.data);
  if (what) return { kind: "different", what };
  return preview.data.hold ? { kind: "hold", ...preview.data.hold } : { kind: "same" };
}

/**
 * Saves the order as "sending" before it goes out. `check` runs after the row
 * is written, in the same transaction, so it holds the database's write lock
 * while everything is read again; it throws Gone to undo the row. Returns null
 * when it did, or when the same order was already written.
 */
export async function writeDown(
  db: PrismaClient, data: Omit<Prisma.OrderUncheckedCreateInput, "status">, check: (tx: Prisma.TransactionClient, created: Order) => Promise<void>,
): Promise<Order | null> {
  try {
    return await db.$transaction(async (tx) => {
      const created = await tx.order.create({ data: { ...data, status: "sending" } });
      await check(tx, created);
      await tx.orderEvent.create({ data: { orderId: created.id, at: created.startedAt, status: "sending", filledQty: 0, detail: "Passed every check. Sending." } });
      return created;
    });
  } catch (error) {
    if (error instanceof Gone || (error as { code?: string }).code === "P2002") return null;
    throw error;
  }
}

export type PlaceOutcome = "sent" | "rejected" | "not-sent" | "unknown" | "stopped";

/** Whether an order ended because Dawn's call was never made, not because you answered for it. */
export const wasNeverMade = (order: Pick<Order, "status" | "looks">): boolean => order.status === "not-sent" && order.looks === 0;

/** Sends an order that writeDown has saved. Once: only a clear answer counts as one, and nothing here tries again. */
export async function placeOnce(db: PrismaClient, broker: OrderBroker, row: Order, order: OrderToSend, clock: () => Date): Promise<PlaceOutcome> {
  let raw: unknown;
  try {
    raw = await broker.place(order);
  } catch {
    raw = null;
  }
  const placed = placedSchema.safeParse(raw);
  const at = clock();
  if (!placed.success) {
    await advance(db, row, { status: "unknown", detail: "No clear answer from the broker. Dawn is looking for the order in the account, and won't send it again." }, at);
    return "unknown";
  }
  if (placed.data.kind === "refused") {
    await advance(db, row, { status: "rejected", detail: "The broker refused the order." }, at);
    return "rejected";
  }
  if (placed.data.kind === "not-made") {
    // Proven, so nothing has to be looked for. This order still never goes out: a new try is a new order.
    await advance(db, row, { status: "not-sent", detail: "The request never left for the broker, so nothing was sent." }, at);
    return "not-sent";
  }
  const { symbol, side, quantity } = order;
  const linked = await link(db, row.id, {
    brokerId: placed.data.brokerId, symbol, side, quantity, ...pricesOf(order), state: "new", createdAt: row.startedAt, placedAgent: null, agentInitiated: true,
  }, at, "Accepted by the broker.", false);
  if (!linked) {
    await stopForProblem(db, row.id, "The broker's answer names a different order from the one found in the account.", at);
    return "stopped";
  }
  return "sent";
}
