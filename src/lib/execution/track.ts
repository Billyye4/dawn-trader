import type { Order, PrismaClient } from "@/generated/prisma/client";
import { latestSwitchId } from "@/lib/approvals/store";
import { ingestPortfolio, recordOrders } from "@/lib/ingest/ingest";
import { readKillSwitch, stopOnUnknownOrders } from "@/lib/kill-switch";
import { checkPin } from "@/lib/security/pin";
import { freshSchema, lookSchema, type Look, type OrderBroker, type OrderReading } from "./broker";
import { symbolsToSell } from "./entries";
import { samePrices } from "./link";
import { advance, note, stopForProblem } from "./record";
import { step } from "./state";

// Follows every unfinished order: reads the account, records what changed,
// cancels what shouldn't stay open, and looks for orders Dawn lost track of.
// Nothing here can send an order.

/** An unknown order not found after this many looks, over at least this long, needs you. */
export const LOST_LOOKS = 3;
export const LOST_AFTER_MS = 2 * 60_000;
/** An order that can't be read, or won't cancel, for this long needs you. */
export const STUCK_AFTER_MS = 5 * 60_000;

const TEXT = {
  lost: "Dawn can't find this order in the account.",
  unread: "Dawn hasn't been able to read this order for 5 minutes.",
  uncancelled: "Dawn asked to cancel this order 5 minutes ago, and it's still open.",
  different: "The order in the account isn't the one Dawn sent.",
  boughtAbove: "The order filled above its price limit.",
  soldBelow: "The sale filled below its price limit.",
  endsToday: "The broker would end this stop at the close, so it wouldn't protect the shares after today.",
  missing: "Dawn can't find this stop in the account any more, so it can't tell whether it still protects the shares.",
} as const;

/** A stop the broker is holding. It can wait for weeks, so nothing has to be looked up for it until it's being cancelled. */
export const isWaitingStop = (order: Pick<Order, "type" | "status" | "cancelReason">): boolean =>
  order.type === "stop" && order.status === "open" && order.cancelReason === null;

/** Why an open order should be cancelled now, or null. */
async function reasonToCancel(db: PrismaClient, order: Order, quotes: Look["quotes"], now: Date): Promise<string | null> {
  // Only stops.ts, or a stock split, ends a stop.
  if (order.type === "stop") return null;
  if (order.side === "sell") {
    // The kill switch doesn't stop sales. "Halt everything" does.
    if ((await readKillSwitch(db)).exitsHalted) return "You halted everything.";
    return now >= order.cancelAfter ? "It didn't fill in time." : null;
  }
  if ((await readKillSwitch(db)).on || (await latestSwitchId(db)) !== order.switchId) return "The kill switch was turned on.";
  const approval = order.suggestionId === null ? null : await db.approval.findUnique({ where: { suggestionId: order.suggestionId } });
  if (!approval || approval.withdrawnAt) return "You withdrew your approval.";
  const quote = quotes.find((q) => q.symbol === order.symbol);
  if (quote && Math.round(quote.last * 100) <= order.stopCents) return "The price reached the stop.";
  if (now >= order.cancelAfter) return "It didn't fill in time.";
  if ((await symbolsToSell(db)).includes(order.symbol)) return "Dawn is selling this stock.";
  return null;
}

const shares = (n: number) => `${n} ${n === 1 ? "share" : "shares"}`;

function describe(order: Order, status: string, filled: number): string {
  if (status === "filled") return `Filled: ${shares(filled)}.`;
  if (status === "rejected") return "The broker rejected the order.";
  if (status === "cancelled") return filled > 0 ? `Cancelled after ${filled} of ${shares(order.quantity)} filled.` : `Cancelled. Nothing was ${order.side === "sell" ? "sold" : "bought"}.`;
  return `${filled} of ${shares(order.quantity)} filled so far.`;
}

export interface Followed {
  orderId: number;
  status: string;
}

/** One pass over every unfinished order. Returns the ones that changed. */
export async function followOrders(db: PrismaClient, broker: OrderBroker, clock: () => Date): Promise<Followed[]> {
  // Sending and following take turns, so an order still "sending" here was cut
  // off by a crash or a restart. It may have gone out.
  for (const order of await db.order.findMany({ where: { status: "sending" } })) {
    await advance(db, order, { status: "unknown", detail: "Dawn stopped while sending this. It's looking for the order in the account, and won't send it again." }, clock());
  }
  const changed = new Map<number, string>();
  let traded = false;
  // "Halt everything" sends nothing, not even for a stop that was on its way out: it stays, and still protects.
  const halted = (await readKillSwitch(db)).exitsHalted;
  // A second look right after a cancel, so it usually shows at once.
  for (let pass = 0; pass < 2; pass++) {
    const waiting = await db.order.findMany({ where: { finishedAt: null }, orderBy: { id: "asc" } });
    if (waiting.every((o) => isWaitingStop(o) || (halted && o.type === "stop" && o.status === "open"))) break;
    const look = await readLook(broker, waiting);
    const now = clock();
    if (look) {
      // Links any order Dawn had lost track of, and stops on one it didn't place.
      await recordOrders(db, look.orders, now);
      await stopOnUnknownOrders(db, now);
    }
    let cancelled = false;
    for (const { id, status } of waiting) {
      const order = await db.order.findUniqueOrThrow({ where: { id } });
      if (order.status !== status) changed.set(id, order.status);
      const reading = look?.orders.find((o) => o.brokerId === order.brokerId) ?? null;
      if (order.status === "unknown") {
        // Only a look at the account counts, and only the first of a pass.
        if (look && pass === 0) await stillLost(db, order, now);
      } else if (look && !reading && isWaitingStop(order)) {
        if (pass === 0) await missing(db, order, now);
      } else if (!look && isWaitingStop(order)) {
        continue; // the exit monitor says when prices and stops can't be read
      } else if (!look || !reading) {
        const since = Math.max((order.lastLookAt ?? order.startedAt).getTime(), order.type === "stop" ? (order.cancelAt?.getTime() ?? 0) : 0);
        if (now.getTime() - since >= STUCK_AFTER_MS) await stopForProblem(db, id, TEXT.unread, now);
        // Cancelling needs no reading, so an account that can't be read doesn't hold it up.
        if (pass === 0) cancelled = (await cancelIfNeeded(db, broker, order, look?.quotes ?? [], now)) || cancelled;
      } else {
        const result = await apply(db, order, reading, now);
        if (result.changed) changed.set(id, result.order.status);
        traded ||= result.order.filledQty > order.filledQty;
        if (result.order.finishedAt === null && pass === 0) cancelled = (await cancelIfNeeded(db, broker, result.order, look.quotes, now)) || cancelled;
      }
    }
    if (!cancelled) break;
  }
  if (traded) await saveAccount(db, broker, clock);
  return [...changed].map(([orderId, status]) => ({ orderId, status }));
}

/**
 * What the exit monitor's own look says about the stops, so following them
 * costs no extra one. Returns the ones that changed.
 */
export async function followStops(db: PrismaClient, broker: OrderBroker, look: Look, clock: () => Date): Promise<Followed[]> {
  const changed: Followed[] = [];
  let traded = false;
  const now = clock();
  for (const order of await db.order.findMany({ where: { type: "stop", status: "open" }, orderBy: { id: "asc" } })) {
    const reading = look.orders.find((o) => o.brokerId === order.brokerId);
    if (!reading) {
      if (isWaitingStop(order)) await missing(db, order, now);
      continue;
    }
    const result = await apply(db, order, reading, now);
    if (result.changed) changed.push({ orderId: order.id, status: result.order.status });
    traded ||= result.order.filledQty > order.filledQty;
  }
  if (traded) await saveAccount(db, broker, clock);
  return changed;
}

/**
 * Asks the broker to end a stop, so its shares can be sold or a new stop can
 * take its place, and looks at once. It may have sold in the meantime, and it
 * may still be there: only a finished one has let go of its shares.
 */
export async function releaseStop(db: PrismaClient, broker: OrderBroker, stop: Order, reason: string, clock: () => Date): Promise<Followed[]> {
  const now = clock();
  const { count } = await db.order.updateMany({ where: { id: stop.id, status: "open", cancelReason: null }, data: { cancelReason: reason, cancelAt: now } });
  if (count === 1) await note(db, stop.id, `Cancelling: ${reason}`, now);
  return followOrders(db, broker, clock);
}

async function readLook(broker: OrderBroker, waiting: readonly Order[]): Promise<Look | null> {
  try {
    return lookSchema.parse(await broker.look([...new Set(waiting.map((o) => o.symbol))]));
  } catch {
    return null;
  }
}

/** Counts one more look that didn't find it. After enough of them, only you can say. */
async function stillLost(db: PrismaClient, order: Order, now: Date): Promise<void> {
  const { looks } = await db.order.update({ where: { id: order.id }, data: { looks: { increment: 1 }, lastLookAt: now } });
  if (looks >= LOST_LOOKS && now.getTime() - order.startedAt.getTime() >= LOST_AFTER_MS) await stopForProblem(db, order.id, TEXT.lost, now);
}

/** Counts a look that didn't show a stop the broker accepted. It may still be there, so its shares are never sold another way. */
async function missing(db: PrismaClient, order: Order, now: Date): Promise<void> {
  const { looks } = await db.order.update({ where: { id: order.id }, data: { looks: { increment: 1 }, lastLookAt: now } });
  if (looks >= LOST_LOOKS) await stopForProblem(db, order.id, TEXT.missing, now);
}

async function apply(db: PrismaClient, order: Order, reading: OrderReading, now: Date): Promise<{ order: Order; changed: boolean }> {
  await db.order.update({ where: { id: order.id }, data: { lastLookAt: now, ...(order.type === "stop" ? { looks: 0 } : {}) } });
  const problem = async (detail: string) => {
    await stopForProblem(db, order.id, detail, now);
    return { order, changed: false };
  };
  if (reading.symbol !== order.symbol || reading.side !== order.side || reading.quantity !== order.quantity || !samePrices(order, reading)) {
    return problem(TEXT.different);
  }
  if (order.type === "stop" && reading.untilCancelled === false) return problem(TEXT.endsToday);
  // A stop sells at any price once it's reached, so there's no limit to compare.
  if (order.type !== "stop" && reading.filledQuantity > 0 && reading.avgFillPrice !== null) {
    const got = reading.avgFillPrice * 100;
    if (order.side === "sell" ? got < order.limitCents - 0.5 : got > order.limitCents + 0.5) {
      await stopForProblem(db, order.id, order.side === "sell" ? TEXT.soldBelow : TEXT.boughtAbove, now);
    }
  }
  const next = step({ status: order.status as "open", quantity: order.quantity, filledQty: order.filledQty }, reading);
  if (next.kind === "problem") return problem(next.detail);
  if (next.kind === "same") return { order, changed: false };
  const moved = await advance(db, order, { status: next.status, filledQty: next.filledQty, avgFillPrice: reading.avgFillPrice, detail: describe(order, next.status, next.filledQty) }, now);
  return { order: await db.order.findUniqueOrThrow({ where: { id: order.id } }), changed: moved };
}

/** Asks the broker to cancel, again on every pass until it's done. Returns whether it asked. */
async function cancelIfNeeded(db: PrismaClient, broker: OrderBroker, order: Order, quotes: Look["quotes"], now: Date): Promise<boolean> {
  // Once decided, it stands, even if the price recovers.
  const reason = order.cancelReason ?? (await reasonToCancel(db, order, quotes, now));
  if (!reason || !order.brokerId) return false;
  if (order.type === "stop" && (await readKillSwitch(db)).exitsHalted) return false;
  if (!order.cancelReason) {
    await db.order.update({ where: { id: order.id }, data: { cancelReason: reason, cancelAt: now } });
    await note(db, order.id, `Cancelling: ${reason}`, now);
  } else if (order.cancelAt && now.getTime() - order.cancelAt.getTime() >= STUCK_AFTER_MS) {
    await stopForProblem(db, order.id, TEXT.uncancelled, now);
  }
  try {
    await broker.cancel(order.brokerId);
  } catch {
    // It may have filled a moment ago. The next look says.
  }
  return true;
}

/** Saves the account as it is after a fill, so Positions shows the shares. */
async function saveAccount(db: PrismaClient, broker: OrderBroker, clock: () => Date): Promise<void> {
  const last = await db.order.findFirst({ where: { filledQty: { gt: 0 } }, orderBy: { lastLookAt: "desc" } });
  if (!last) return;
  const none = async () => [];
  // A failure is recorded by ingestPortfolio, and the next refresh reads the account anyway.
  await ingestPortfolio(db, {
    now: clock(),
    provider: { name: broker.name, getDailyBars: none, getQuotes: none, drainCost: () => 0, getPortfolio: async () => freshSchema.parse(await broker.fresh(last.symbol)).portfolio },
  });
}

export type Settled = { ok: boolean; message: string };

/**
 * Your answer that an unknown order isn't in the Robinhood app. Needs the PIN,
 * because it stops counting the order against your limits. If the order turns
 * up later, it counts as one Dawn didn't place, and stops everything.
 */
export async function settleNotSent(db: PrismaClient, orderId: number, pin: unknown, now: Date): Promise<Settled> {
  const gone = { ok: false, message: "That order isn't waiting for an answer any more. Reload the page." };
  const order = await db.order.findUnique({ where: { id: orderId } });
  if (!order || order.status !== "unknown") return gone;
  if (!isLost(order, now)) return { ok: false, message: "Dawn is still looking for it. Try again in a few minutes." };
  const check = await checkPin(db, pin, now);
  if (!check.ok) return { ok: false, message: check.reason === "none" ? "Set a PIN first, in Settings > Risk limits." : check.message };
  const done = await advance(db, order, { status: "not-sent", detail: "You checked: it isn't in the account." }, now);
  if (!done) return gone;
  return { ok: true, message: `Saved. ${order.side === "sell" ? "Dawn checks this stock's stop and target again. " : ""}The kill switch stays on until you turn it off in Settings.` };
}

/** Whether Dawn has given up looking for this order and needs you. */
export const isLost = (order: Pick<Order, "status" | "looks" | "startedAt">, now: Date): boolean =>
  order.status === "unknown" && order.looks >= LOST_LOOKS && now.getTime() - order.startedAt.getTime() >= LOST_AFTER_MS;
