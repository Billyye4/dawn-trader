import type { PrismaClient } from "@/generated/prisma/client";
import type { Ceilings } from "@/lib/checklist/limits";
import { dueAlerts, type AlertEvent } from "./collect";
import { ALERT_TEXT, type AlertKind, type AlertText } from "./kinds";

export const MAX_TRIES = 3;
export const RETRY_MS = 5 * 60_000;

export type SendResult = { shown: true } | { shown: false; error: string; final?: boolean };
export type SendAlert = (text: AlertText) => Promise<SendResult>;
export type Delivered = { kind: AlertKind; shown: true } | { kind: AlertKind; shown: false; error: string };

/** Takes an event before sending it, so two workers or a restart can't both send it. Returns false when it isn't this one's turn. */
async function claim(db: PrismaClient, event: AlertEvent, now: Date): Promise<boolean> {
  const existing = await db.alert.findUnique({ where: { key: event.key } });
  if (!existing) {
    try {
      await db.alert.create({ data: { ...event, createdAt: now, lastTryAt: now } });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") return false; // someone else just took it
      throw error;
    }
  }
  if (existing.shownAt || existing.tries >= MAX_TRIES || now.getTime() - existing.lastTryAt.getTime() < RETRY_MS) return false;
  const { count } = await db.alert.updateMany({
    where: { key: event.key, tries: existing.tries, shownAt: null }, data: { tries: existing.tries + 1, lastTryAt: now },
  });
  return count === 1;
}

/** Sends every due alert once, trying a failed one up to 3 times, 5 minutes apart. Returns what was tried. */
export async function deliverAlerts(db: PrismaClient, now: Date, send: SendAlert, ceilings: Ceilings | null): Promise<Delivered[]> {
  const out: Delivered[] = [];
  for (const event of await dueAlerts(db, now, ceilings)) {
    if (!(await claim(db, event, now))) continue;
    let result: SendResult;
    try {
      result = await send(ALERT_TEXT[event.kind]);
    } catch {
      result = { shown: false, error: "The alert couldn't be sent." };
    }
    await db.alert.update({
      where: { key: event.key },
      data: result.shown ? { shownAt: now, error: null } : { error: result.error, ...(result.final ? { tries: MAX_TRIES } : {}) },
    });
    out.push(result.shown ? { kind: event.kind, shown: true } : { kind: event.kind, shown: false, error: result.error });
  }
  return out;
}
