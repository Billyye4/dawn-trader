import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { effectiveOverrides, type EditPlan, type LimitChangeRow } from "./limit-edits";
import { resolveLimits, type ResolvedLimits } from "./limits";

// Reading and writing the risk-limit change log (RiskLimitChange). The rules
// for what a change does live in limit-edits.ts; this only stores them.

type Client = PrismaClient | Prisma.TransactionClient;

export function loadLimitChanges(db: Client): Promise<LimitChangeRow[]> {
  return db.riskLimitChange.findMany({ orderBy: { id: "asc" } });
}

/** The limits in force at `now`: defaults with the stored edits that have taken effect. Pending raises don't count yet. */
export async function loadLimits(db: Client, now: Date): Promise<ResolvedLimits> {
  return resolveLimits(effectiveOverrides(await loadLimitChanges(db), now));
}

/**
 * Stores a planned edit in one transaction: cancels the pending changes it
 * replaces (only ones still pending) and appends the new changes.
 */
export async function applyPlan(db: PrismaClient, plan: Extract<EditPlan, { ok: true }>, now: Date): Promise<void> {
  await db.$transaction([
    db.riskLimitChange.updateMany({ where: { id: { in: plan.cancel }, cancelledAt: null, effectiveAt: { gt: now } }, data: { cancelledAt: now } }),
    ...plan.changes.map((c) => db.riskLimitChange.create({ data: { ...c, requestedAt: now } })),
  ]);
}

/** Cancels one pending change. Returns false when it isn't pending (already in effect, cancelled, or unknown). */
export async function cancelPending(db: PrismaClient, id: number, now: Date): Promise<boolean> {
  const { count } = await db.riskLimitChange.updateMany({ where: { id, cancelledAt: null, effectiveAt: { gt: now } }, data: { cancelledAt: now } });
  return count === 1;
}
