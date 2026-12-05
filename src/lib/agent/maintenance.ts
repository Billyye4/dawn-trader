import type { PrismaClient } from "@/generated/prisma/client";
import { claudeTransport } from "./cli";
import { agentConfig } from "./config";
import { runAgent, scheduledAgentKey } from "./run";
import { scoreSuggestions } from "./scoring";
import { etParts } from "@/lib/worker/schedule";

/** Memory stamp is only an optimization: horizon upserts stay idempotent after restart. */
export async function agentMaintenance(db: PrismaClient, now: Date, previousScoreStamp: string) {
  const bars = await db.ingestRun.findFirst({ where: { kind: "bars", status: { in: ["ok", "partial"] } }, orderBy: { id: "desc" } });
  const stamp = etParts(now).date + ":" + (bars?.id ?? 0);
  const scored = stamp !== previousScoreStamp ? await scoreSuggestions(db, now) : 0;
  const cfg = agentConfig();
  const key = cfg.enabled ? scheduledAgentKey(now) : null;
  if (key && !await db.agentRun.findUnique({ where: { scheduleKey: key } })) {
    await runAgent(db, cfg, claudeTransport(cfg.databaseUrl, undefined, cfg.model), now, key);
  }
  return { stamp, scored };
}
