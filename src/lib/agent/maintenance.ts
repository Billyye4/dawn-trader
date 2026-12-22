import type { PrismaClient } from "@/generated/prisma/client";
import { ingestQuotes, type IngestResult } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { claudeTransport } from "./cli";
import { agentConfig } from "./config";
import { runAgent, scheduledAgentKey } from "./run";
import { scoreSuggestions } from "./scoring";
import { readKillSwitch } from "@/lib/kill-switch";
import { etParts } from "@/lib/worker/schedule";

/** Memory stamp is only an optimization: horizon upserts stay idempotent after restart. */
/** A quote run this recent is fresh enough for the agent; don't fetch another. */
const PRE_RUN_QUOTES_GAP_MS = 5 * 60_000;

/**
 * Scores past picks once per new bar run, and starts a scheduled agent run when
 * one is due. Right before that run it fetches fresh quotes for the watchlist
 * and SPY, so the agent prices candidates from seconds-old quotes whatever the
 * background cadence. If that fetch fails, the agent falls back to its usual
 * rule (a quote under an hour old) and skips the run without one.
 */
export async function agentMaintenance(db: PrismaClient, now: Date, previousScoreStamp: string, provider?: MarketDataProvider) {
  const bars = await db.ingestRun.findFirst({ where: { kind: "bars", status: { in: ["ok", "partial"] } }, orderBy: { id: "desc" } });
  const stamp = etParts(now).date + ":" + (bars?.id ?? 0);
  const scored = stamp !== previousScoreStamp ? await scoreSuggestions(db, now) : 0;
  const cfg = agentConfig();
  const key = cfg.enabled ? scheduledAgentKey(now) : null;
  let quotes: IngestResult | null = null;
  if (key && !await db.agentRun.findUnique({ where: { scheduleKey: key } })) {
    // At most one pre-run fetch every few minutes, even if the run keeps
    // failing before it's recorded, so a stuck run can't start a CLI run each tick.
    const recent = await db.ingestRun.findFirst({
      where: { kind: "quotes", startedAt: { gte: new Date(now.getTime() - PRE_RUN_QUOTES_GAP_MS) } },
    });
    // With the kill switch on, the run below is logged as skipped; don't pay for quotes first.
    if (provider && !recent && !(await readKillSwitch(db)).on) {
      const watched = await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } });
      quotes = await ingestQuotes(db, { provider, now, symbols: [...new Set([...watched.map(s => s.symbol), "SPY"])] });
    }
    await runAgent(db, cfg, claudeTransport(cfg.databaseUrl, undefined, cfg.model), now, key);
  }
  return { stamp, scored, quotes };
}
