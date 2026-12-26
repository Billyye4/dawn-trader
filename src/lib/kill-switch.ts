import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { UNSEEN_ORDER } from "@/lib/dashboard/orders";
import { checkPin } from "@/lib/security/pin";

// The kill switch (ARCHITECTURE.md, "Approvals and limits"). While it's on, no
// agent run starts, and a run already going saves no picks. No approved order
// is sent, and Dawn's own unfilled buys are cancelled (src/lib/execution/).
// Refreshes, the unknown-order check and backups carry on, and so does selling
// at a stop, at a target or on trading day 20, because that lowers risk. "Halt
// everything" stops Dawn's selling too. A stop held at the broker stays there
// either way: taking it away would only leave the shares unprotected.
//
// Turning it on is immediate and needs no PIN. Turning it off needs the PIN,
// every order Dawn didn't place marked as seen, and your answer about any order
// Dawn lost track of.

export type SwitchSource = "you" | "terminal" | "unknown-order" | "order-problem";

export interface KillSwitch {
  on: boolean;
  since: Date | null;
  /** Who turned it on; "unreadable" when Dawn couldn't read it, which counts as on. */
  source: SwitchSource | "unreadable" | null;
  /** Whether selling is stopped too. Only ever true while the switch is on. */
  exitsHalted: boolean;
}

export const SOURCE_TEXT: Record<SwitchSource | "unreadable", string> = {
  you: "You turned it on.",
  terminal: "It was turned on from a terminal on this computer.",
  "unknown-order": "Dawn turned it on, because an order it didn't place showed up in your account.",
  "order-problem": "Dawn turned it on, because something unexpected happened with an order. See Positions.",
  unreadable: "Dawn couldn't read the switch, so it counts as on. Check that the database is up to date (README, \"If something looks wrong\").",
};

/** Whether Dawn still sells while the switch is on. Empty when it can't place orders at all. */
export const exitsText = (s: Pick<KillSwitch, "exitsHalted">, canSell: boolean): string =>
  !canSell ? "" : s.exitsHalted ? "Dawn doesn't sell at a stop, at a target or on day 20 either. A stop already held at the broker stays there and can still sell; stocks without one aren't protected." : "Dawn still sells at a stop, at a target or on day 20.";

type Client = PrismaClient | Prisma.TransactionClient;

const isSource = (s: string): s is SwitchSource => s === "you" || s === "terminal" || s === "unknown-order" || s === "order-problem";

/** The switch now. An error counts as on: when in doubt, Dawn stops. */
export async function readKillSwitch(db: Client): Promise<KillSwitch> {
  try {
    const row = await db.killSwitchChange.findFirst({ orderBy: { id: "desc" } });
    if (!row?.on) return { on: false, since: row?.at ?? null, source: null, exitsHalted: false };
    return { on: true, since: row.at, source: isSource(row.source) ? row.source : "unreadable", exitsHalted: row.haltsExits };
  } catch {
    return { on: true, since: null, source: "unreadable", exitsHalted: true };
  }
}

/** Turns it on. Returns false when it was already on, which adds no row. */
export async function turnOn(db: PrismaClient, source: SwitchSource, now: Date): Promise<boolean> {
  const row = await db.killSwitchChange.findFirst({ orderBy: { id: "desc" }, select: { on: true } });
  if (row?.on) return false;
  await db.killSwitchChange.create({ data: { at: now, on: true, source } });
  return true;
}

/**
 * "Halt everything": the kill switch, plus no selling at all. Works
 * whether the switch is already on or not. Returns false when nothing changed.
 */
export async function haltEverything(db: PrismaClient, source: "you" | "terminal", now: Date): Promise<boolean> {
  const row = await db.killSwitchChange.findFirst({ orderBy: { id: "desc" }, select: { on: true, haltsExits: true } });
  if (row?.on && row.haltsExits) return false;
  await db.killSwitchChange.create({ data: { at: now, on: true, source, haltsExits: true } });
  return true;
}

class StillOpen extends Error {}

/** Why the switch has to stay on, or null. */
async function mustStayOn(db: Client): Promise<string | null> {
  if ((await db.brokerOrder.count({ where: UNSEEN_ORDER })) > 0) return "Check the orders Dawn didn't place first: mark them as seen on Today, then turn this off.";
  if ((await db.order.count({ where: { status: "unknown" } })) > 0) return "Dawn doesn't know whether one of its orders went through. Answer that on Positions first, then turn this off.";
  return null;
}

export type SwitchResult = { ok: boolean; message: string };

/** Turns it off, with the PIN. Refused while an order Dawn didn't place hasn't been marked as seen, or one of its own is unknown. */
export async function turnOff(db: PrismaClient, pin: unknown, now: Date): Promise<SwitchResult> {
  const current = await readKillSwitch(db);
  if (current.source === "unreadable" && current.since === null) return { ok: false, message: "Dawn can't read the kill switch, so it can't turn it off." };
  if (!current.on) return { ok: true, message: "The kill switch is already off." };
  const early = await mustStayOn(db);
  if (early) return { ok: false, message: early };
  const check = await checkPin(db, pin, now);
  if (!check.ok) return { ok: false, message: `Still on. ${check.message}` };
  try {
    await db.$transaction(async (tx) => {
      // The write comes first, so it holds the database's write lock while the
      // orders are counted. An order saved before it is counted here; one saved
      // after it finds the switch off and turns it back on.
      await tx.killSwitchChange.create({ data: { at: now, on: false, source: "you" } });
      const late = await mustStayOn(tx);
      if (late) throw new StillOpen(late);
    });
  } catch (error) {
    if (error instanceof StillOpen) return { ok: false, message: error.message };
    throw error;
  }
  return { ok: true, message: "The kill switch is off. Agent runs start again at their next scheduled time." };
}

/**
 * Turns it on when the account has an order Dawn didn't place that you haven't
 * marked as seen. Runs right after orders are saved, and again on every worker
 * tick in case the worker stopped in between. Returns whether it turned it on.
 */
export async function stopOnUnknownOrders(db: PrismaClient, now: Date): Promise<boolean> {
  if ((await db.brokerOrder.count({ where: UNSEEN_ORDER })) === 0) return false;
  return turnOn(db, "unknown-order", now);
}
