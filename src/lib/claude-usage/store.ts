import type { PrismaClient } from "@/generated/prisma/client";
import type { PlanReading, TokenCount } from "./read";

/** Token counts as columns of IngestRun and AgentRun; all null when a run didn't report them. */
export function tokenColumns(tokens: TokenCount | null | undefined) {
  return {
    inputTokens: tokens?.input ?? null,
    cacheWriteTokens: tokens?.cacheWrite ?? null,
    cacheReadTokens: tokens?.cacheRead ?? null,
    outputTokens: tokens?.output ?? null,
  };
}

/**
 * Keeps the newest reading of each plan limit. It's for display only, so a
 * failure to save it is swallowed: it must never fail the run it came from.
 */
export async function savePlanReadings(db: PrismaClient, readings: readonly PlanReading[]): Promise<void> {
  try {
    for (const { window, usedPct, resetsAt, readAt } of readings) {
      const stored = await db.planLimit.findUnique({ where: { window } });
      if (stored && stored.readAt > readAt) continue;
      const data = { usedPct, resetsAt, readAt };
      await db.planLimit.upsert({ where: { window }, create: { window, ...data }, update: data });
    }
  } catch {
    // Shown as an older reading, with its time.
  }
}
