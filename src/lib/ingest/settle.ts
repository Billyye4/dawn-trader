import type { PrismaClient } from "@/generated/prisma/client";

// Records the Claude cost of a price run whose cost was never saved. While any
// cost this month is unknown, the agent won't start (src/lib/agent/budget.ts).

/**
 * After this long a "running" record can't still be a live run: the longest
 * job, a full research fetch, is 16 CLI runs of at most 2 minutes each, all
 * recorded with the time the fetch began.
 */
export const CUT_OFF_AFTER_MS = 45 * 60_000;

/**
 * Enters the cost of an unresolved Robinhood run and returns the line to print.
 * A finished run only gets its cost. One still marked "running" was cut off
 * (cancelled, or the PC or worker stopped), so it's also closed as failed, once
 * it's too old to be live. If it was live after all, it saves its own result
 * and cost over this when it finishes.
 */
export async function settleIngest(db: PrismaClient, id: number, usd: number, now = new Date()): Promise<string> {
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(usd) || usd < 0) throw new Error("Invalid run id or cost.");
  const run = await db.ingestRun.findUnique({ where: { id } });
  if (!run) throw new Error(`There's no price run #${id}.`);
  if (run.provider !== "robinhood" || run.costUsd !== null) throw new Error("Only Robinhood runs with an unknown cost can be settled.");

  const cutOff = run.status === "running";
  const minutesLeft = Math.ceil((run.startedAt.getTime() + CUT_OFF_AFTER_MS - now.getTime()) / 60_000);
  if (cutOff && minutesLeft > 0) {
    throw new Error(`Run #${id} may still be going. If it was cut off, settle it in ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}.`);
  }
  const { count } = await db.ingestRun.updateMany({
    // Only if nothing changed since it was read, so a real cost is never replaced.
    where: { id, status: run.status, costUsd: null },
    data: cutOff
      ? { costUsd: usd, status: "failed", finishedAt: now, detail: "Cut off before it finished. The cost was entered by hand." }
      : { costUsd: usd },
  });
  if (count !== 1) throw new Error(`Run #${id} just finished on its own. Nothing was changed.`);
  return cutOff ? `Run #${id} was cut off: closed as failed, with the cost you entered.` : `Ingest usage settled for #${id}`;
}
