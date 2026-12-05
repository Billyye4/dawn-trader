import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { etParts, etToUtc } from "@/lib/worker/schedule";
export function monthStart(now: Date) {
  return etToUtc(etParts(now).date.slice(0, 8) + "01", 0);
}
type Client = PrismaClient | Prisma.TransactionClient;
export async function budgetUsage(db: Client, now: Date) {
  const since = monthStart(now);
  const [runs, ingest] = await Promise.all([
    db.agentRun.findMany({ where: { startedAt: { gte: since } }, select: { costUsd: true, reservedCents: true, status: true } }),
    db.ingestRun.findMany({ where: { startedAt: { gte: since } }, select: { costUsd: true, provider: true, status: true } }),
  ]);
  const agentUsd = runs.reduce((n, r) => n + (r.costUsd ?? r.reservedCents / 100), 0);
  const ingestUsd = ingest.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  const unknownIngest = ingest.some(r => r.provider === "robinhood" && r.costUsd === null);
  const unknownAgent = runs.some(r => r.costUsd === null && r.reservedCents > 0 && r.status !== "running");
  return { agentUsd, ingestUsd, totalUsd: agentUsd + ingestUsd, unknownIngest, unknownAgent };
}
