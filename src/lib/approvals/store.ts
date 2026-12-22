import type { PrismaClient } from "@/generated/prisma/client";
import type { Ceilings } from "@/lib/checklist/limits";
import { readKillSwitch } from "@/lib/kill-switch";
import { checkPin } from "@/lib/security/pin";
import { checkApproval, isApprovable, isPractice, type ApprovalCheck, type Client, type OpenApproval } from "./check";
import { expiresAt, isExpired } from "./expiry";

// Your answers to suggestions. Nothing here sends an order: the sending step
// (src/lib/execution/send.ts) reads liveApproval and nothing else.
//
// Each suggestion gets one answer, for good. An approval ends when you
// withdraw it, when it expires, or when the kill switch changes at all after
// it: turning the switch off again doesn't bring it back. Once an order exists
// for it, it can't be sent again.

export type Answer = { ok: boolean; message: string };

export const NOTE_MAX = 500;
const GONE = "That suggestion can't be answered. Reload the page.";
const ANSWERED = "You already answered this one.";
const EXPIRED = "This suggestion has expired.";

const isDuplicate = (error: unknown) => (error as { code?: string }).code === "P2002";

const loadPick = (db: Client, id: number) =>
  db.suggestion.findUnique({ where: { id }, include: { run: { select: { screenRunId: true, candidatePolicy: true } }, approval: true, practice: true, order: true } });

/** The newest kill switch change, or 0 when it has never been used. */
export async function latestSwitchId(db: Client): Promise<number> {
  return (await db.killSwitchChange.findFirst({ orderBy: { id: "desc" }, select: { id: true } }))?.id ?? 0;
}

export type LiveApproval = OpenApproval & { stopCents: number; targetCents: number; switchId: number; expiresAt: Date };

/**
 * Every approval that could still be sent. Empty while the kill switch is on or
 * can't be read. `claiming` is the suggestion whose order row the sending step
 * has just written, in the same transaction: only its own row is overlooked.
 */
export async function openApprovals(db: Client, now: Date, claiming?: number): Promise<LiveApproval[]> {
  if ((await readKillSwitch(db)).on) return [];
  const switchId = await latestSwitchId(db);
  const unsent = { suggestion: { order: null } };
  const rows = await db.approval.findMany({
    where: {
      decision: "approved", withdrawnAt: null, expiresAt: { gt: now }, switchId,
      ...(claiming === undefined ? unsent : { OR: [unsent, { suggestionId: claiming }] }),
    },
    include: { suggestion: { include: { run: { select: { screenRunId: true, candidatePolicy: true } } } } },
    orderBy: { id: "asc" },
  });
  return rows.flatMap((a) =>
    // Checked again here, so a row written any other way still can't be sent.
    !isApprovable(a.suggestion) || a.symbol !== a.suggestion.symbol || isExpired(a.suggestion.createdAt, now) || !a.quantity || !a.limitCents || !a.stopCents || !a.targetCents
      ? []
      : [{ suggestionId: a.suggestionId, symbol: a.symbol, quantity: a.quantity, limitCents: a.limitCents, stopCents: a.stopCents, targetCents: a.targetCents, switchId, expiresAt: a.expiresAt }]);
}

/** The one thing the sending step may read: this suggestion's approval, if it can still be sent. */
export async function liveApproval(db: Client, suggestionId: number, now: Date, claiming = false): Promise<LiveApproval | null> {
  return (await openApprovals(db, now, claiming ? suggestionId : undefined)).find((a) => a.suggestionId === suggestionId) ?? null;
}

class Refused extends Error {
  constructor(readonly rule: string, readonly detail: string) { super(detail); }
}

export interface Shown {
  quantity: number;
  limitCents: number;
}

/**
 * Approves the exact order you were shown, with your PIN. The order is worked
 * out again inside the transaction that saves it; if it isn't the one on your
 * screen any more, nothing is approved. `canSend` only words the answer: it's
 * whether this database has a broker to send to (execution/make-broker.ts).
 */
export async function approve(db: PrismaClient, id: number, shown: Shown, pin: unknown, ceilings: Ceilings | null, now: Date, canSend = false): Promise<Answer> {
  const pick = await loadPick(db, id);
  if (!pick || pick.source !== "agent") return { ok: false, message: GONE };
  if (pick.approval) return { ok: false, message: ANSWERED };
  const refuse = async (rule: string, detail: string): Promise<Answer> => {
    await db.riskEvent.create({ data: { ts: now, suggestionId: id, rule, detail } });
    return { ok: false, message: `Not approved. ${detail}` };
  };
  if (isExpired(pick.createdAt, now)) return refuse("expired", EXPIRED);
  const problem = (check: ApprovalCheck): Refused | null => {
    if (!check.ok) return new Refused(check.rule, check.detail);
    const { quantity, limitCents } = check.order;
    return quantity === shown.quantity && limitCents === shown.limitCents ? null
      : new Refused("changed", "The price moved, so the order changed. Check the new one and approve again.");
  };
  // Checked before the PIN, so a refusal doesn't use up a PIN try.
  const early = problem(await checkApproval(db, pick, await openApprovals(db, now), ceilings, now));
  if (early) return refuse(early.rule, early.detail);
  const pinCheck = await checkPin(db, pin, now);
  if (!pinCheck.ok) return { ok: false, message: pinCheck.reason === "none" ? "Not approved. Set a PIN first, in Settings > Risk limits." : `Not approved. ${pinCheck.message}` };
  try {
    await db.$transaction(async (tx) => {
      // The write comes first, so it holds the database's write lock while
      // everything is checked again. A kill switch turned on before this is
      // seen here; one turned on after it ends the approval through switchId.
      // Until the update below fills in the order and switchId, the row can't be sent.
      const row = await tx.approval.create({ data: {
        suggestionId: id, decision: "approved", decidedAt: now, expiresAt: expiresAt(pick.createdAt), symbol: pick.symbol,
      } });
      const check = await checkApproval(tx, pick, await openApprovals(tx, now), ceilings, now);
      const late = problem(check);
      if (late) throw late;
      if (check.ok) {
        const { quantity, limitCents, stopCents, targetCents } = check.order;
        await tx.approval.update({ where: { id: row.id }, data: { quantity, limitCents, stopCents, targetCents, switchId: await latestSwitchId(tx) } });
      }
    });
  } catch (error) {
    if (error instanceof Refused) return refuse(error.rule, error.detail);
    if (isDuplicate(error)) return { ok: false, message: ANSWERED };
    throw error;
  }
  return { ok: true, message: canSend ? "Approved. Dawn checks everything again, then sends it." : "Approved. Nothing was sent: Dawn can't place orders yet." };
}

/** Rejects a suggestion. Needs no PIN, and can't be undone. */
export async function reject(db: PrismaClient, id: number, note: string | null, now: Date): Promise<Answer> {
  const pick = await loadPick(db, id);
  if (!pick || !isApprovable(pick)) return { ok: false, message: GONE };
  if (pick.approval) return { ok: false, message: ANSWERED };
  if (isExpired(pick.createdAt, now)) return { ok: false, message: EXPIRED };
  try {
    await db.approval.create({ data: { suggestionId: id, decision: "rejected", decidedAt: now, expiresAt: expiresAt(pick.createdAt), symbol: pick.symbol, note: note?.trim().slice(0, NOTE_MAX) || null } });
  } catch (error) {
    if (isDuplicate(error)) return { ok: false, message: ANSWERED };
    throw error;
  }
  return { ok: true, message: "Rejected." };
}

/**
 * Takes back an approval. The safer direction: at once, with no PIN. If its
 * order is already with the broker, the order loop cancels what hasn't filled.
 */
export async function withdraw(db: PrismaClient, id: number, now: Date): Promise<Answer> {
  const { count } = await db.approval.updateMany({
    where: { suggestionId: id, decision: "approved", withdrawnAt: null, suggestion: { OR: [{ order: null }, { order: { finishedAt: null } }] } }, data: { withdrawnAt: now },
  });
  if (count !== 1) return { ok: false, message: "There's no approval to withdraw." };
  const sent = await db.order.findUnique({ where: { suggestionId: id }, select: { id: true } });
  return { ok: true, message: sent ? "Withdrawn. Dawn is cancelling whatever hasn't filled." : "Withdrawn." };
}

/** Records your practice yes or no on a research pick. No PIN, no order, and no changing it once you may have seen more. */
export async function answerPractice(db: PrismaClient, id: number, yes: boolean, now: Date): Promise<Answer> {
  const pick = await loadPick(db, id);
  if (!pick || !isPractice(pick)) return { ok: false, message: GONE };
  if (pick.practice) return { ok: false, message: ANSWERED };
  if (isExpired(pick.createdAt, now)) return { ok: false, message: EXPIRED };
  try {
    await db.practiceAnswer.create({ data: { suggestionId: id, yes, answeredAt: now } });
  } catch (error) {
    if (isDuplicate(error)) return { ok: false, message: ANSWERED };
    throw error;
  }
  return { ok: true, message: `Practice answer saved: ${yes ? "Yes" : "No"}.` };
}
