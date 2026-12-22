import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { UNSEEN_ORDER } from "@/lib/dashboard/orders";
import { checkPin } from "@/lib/security/pin";

// The kill switch (ARCHITECTURE.md, "Approvals and limits"). While it's on, no
// agent run starts, and a run already going saves no picks. The phase 5
// executor will check it too: no new entries, and Dawn's own unfilled entry
// orders cancelled. Refreshes, the unknown-order check and backups carry on.
//
// Turning it on is immediate and needs no PIN. Turning it off needs the PIN,
// and every order Dawn didn't place marked as seen.

export type SwitchSource = "you" | "terminal" | "unknown-order";

export interface KillSwitch {
  on: boolean;
  since: Date | null;
  /** Who turned it on; "unreadable" when Dawn couldn't read it, which counts as on. */
  source: SwitchSource | "unreadable" | null;
}

export const SOURCE_TEXT: Record<SwitchSource | "unreadable", string> = {
  you: "You turned it on.",
  terminal: "It was turned on from a terminal on this computer.",
  "unknown-order": "Dawn turned it on, because an order it didn't place showed up in your account.",
  unreadable: "Dawn couldn't read the switch, so it counts as on. Check that the database is up to date (README, \"If something looks wrong\").",
};

type Client = PrismaClient | Prisma.TransactionClient;

const isSource = (s: string): s is SwitchSource => s === "you" || s === "terminal" || s === "unknown-order";

/** The switch now. An error counts as on: when in doubt, Dawn stops. */
export async function readKillSwitch(db: Client): Promise<KillSwitch> {
  try {
    const row = await db.killSwitchChange.findFirst({ orderBy: { id: "desc" } });
    if (!row?.on) return { on: false, since: row?.at ?? null, source: null };
    return { on: true, since: row.at, source: isSource(row.source) ? row.source : "unreadable" };
  } catch {
    return { on: true, since: null, source: "unreadable" };
  }
}

/** Turns it on. Returns false when it was already on, which adds no row. */
export async function turnOn(db: PrismaClient, source: SwitchSource, now: Date): Promise<boolean> {
  const row = await db.killSwitchChange.findFirst({ orderBy: { id: "desc" }, select: { on: true } });
  if (row?.on) return false;
  await db.killSwitchChange.create({ data: { at: now, on: true, source } });
  return true;
}

class UnseenOrders extends Error {}

export type SwitchResult = { ok: boolean; message: string };

/** Turns it off, with the PIN. Refused while an order Dawn didn't place hasn't been marked as seen. */
export async function turnOff(db: PrismaClient, pin: unknown, now: Date): Promise<SwitchResult> {
  const current = await readKillSwitch(db);
  if (current.source === "unreadable" && current.since === null) return { ok: false, message: "Dawn can't read the kill switch, so it can't turn it off." };
  if (!current.on) return { ok: true, message: "The kill switch is already off." };
  const unseen = "Check the orders Dawn didn't place first: mark them as seen on Today, then turn this off.";
  if ((await db.brokerOrder.count({ where: UNSEEN_ORDER })) > 0) return { ok: false, message: unseen };
  const check = await checkPin(db, pin, now);
  if (!check.ok) return { ok: false, message: `Still on. ${check.message}` };
  try {
    await db.$transaction(async (tx) => {
      // The write comes first, so it holds the database's write lock while the
      // orders are counted. An order saved before it is counted here; one saved
      // after it finds the switch off and turns it back on.
      await tx.killSwitchChange.create({ data: { at: now, on: false, source: "you" } });
      if ((await tx.brokerOrder.count({ where: UNSEEN_ORDER })) > 0) throw new UnseenOrders();
    });
  } catch (error) {
    if (error instanceof UnseenOrders) return { ok: false, message: unseen };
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
