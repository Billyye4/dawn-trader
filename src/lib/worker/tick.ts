import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import { ingestDailyBars, ingestPortfolio, ingestQuotes, type IngestResult } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { runBackup, runVerify } from "@/lib/backup/backup";
import {
  DEFAULT_SCHEDULE,
  dueJobs,
  dueMaintenance,
  type JobKind,
  type MaintenanceKind,
  type ScheduleConfig,
} from "./schedule";

const DAY_MS = 24 * 60 * 60 * 1000;
/** After a failed attempt, wait this long before trying the same job again. */
export const RETRY_AFTER_MS = 5 * 60 * 1000;
/** What `attempts` is keyed by: each job, plus the new-symbol backfill on its own. */
export type AttemptKey = JobKind | "backfill";
/** How far back the first bar fetch goes; the backtest gate needs years of history. */
const BACKFILL_DAYS = 3 * 365;
/** Later fetches re-read two weeks, which also repairs a missed day or a revised bar. */
const REFRESH_DAYS = 14;

async function lastSuccess(db: PrismaClient, kind: JobKind): Promise<Date | null> {
  const run = await db.ingestRun.findFirst({
    where: { kind, status: { in: ["ok", "partial"] } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}

/** Symbols with no daily bars stored yet. */
async function withoutBars(db: PrismaClient, symbols: string[]): Promise<string[]> {
  const covered = await db.bar.groupBy({ by: ["symbol"], where: { interval: "day", symbol: { in: symbols } } });
  const have = new Set(covered.map((row) => row.symbol));
  return symbols.filter((symbol) => !have.has(symbol));
}

/**
 * One pass of the worker: runs every job that is due, one after another.
 * `attempts` remembers recent attempts across ticks so a failing job retries
 * every few minutes instead of every tick; `backfilled` remembers which new
 * symbols have already had their history fetched.
 */
export async function tick(
  db: PrismaClient,
  provider: MarketDataProvider,
  now: Date,
  attempts: Map<AttemptKey, number>,
  backfilled: Set<string> = new Set(),
  cfg: ScheduleConfig = DEFAULT_SCHEDULE,
): Promise<IngestResult[]> {
  const last = {
    bars: await lastSuccess(db, "bars"),
    quotes: await lastSuccess(db, "quotes"),
    portfolio: await lastSuccess(db, "portfolio"),
  };
  const symbols = [...new Set([...(await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } })).map(s => s.symbol), "SPY"])];
  const results: IngestResult[] = [];
  const due = dueJobs(now, last, cfg);
  const since = (days: number) => ({ from: new Date(now.getTime() - days * DAY_MS), to: now });
  const retryOk = (kind: AttemptKey) => {
    const tried = attempts.get(kind);
    return tried === undefined || now.getTime() - tried >= RETRY_AFTER_MS;
  };

  // A symbol added since the last bar run has no history, so the screen can't
  // use it. Fetch just those symbols now instead of waiting for the next
  // scheduled run. Only when that run isn't due (it backfills everything
  // anyway), so a backfill can never stand in for a missed scheduled refresh.
  // Each symbol is tried once per worker process unless the whole run failed,
  // so a ticker Robinhood doesn't know isn't asked for every few minutes; the
  // scheduled runs still include it.
  if (!due.includes("bars") && retryOk("backfill")) {
    const missing = (await withoutBars(db, symbols)).filter((symbol) => !backfilled.has(symbol));
    if (missing.length > 0) {
      attempts.set("backfill", now.getTime());
      const result = await ingestDailyBars(db, { provider, now, symbols: missing, range: since(BACKFILL_DAYS) });
      if (result.status !== "failed") missing.forEach((symbol) => backfilled.add(symbol));
      results.push(result);
    }
  }

  for (const kind of due) {
    if (!retryOk(kind)) continue;
    attempts.set(kind, now.getTime());

    if (kind === "bars") {
      const days = (await withoutBars(db, symbols)).length === 0 ? REFRESH_DAYS : BACKFILL_DAYS;
      results.push(await ingestDailyBars(db, { provider, now, symbols, range: since(days) }));
    } else if (kind === "quotes") {
      results.push(await ingestQuotes(db, { provider, now, symbols }));
    } else {
      results.push(await ingestPortfolio(db, { provider, now }));
    }
  }
  return results;
}

export interface MaintenanceResult {
  kind: MaintenanceKind;
  status: string;
  file: string | null;
  detail: string | null;
}

/**
 * Runs the nightly backup and the weekly restore check when due. A failed
 * check is tried again the next day rather than waiting a week.
 */
export async function maintenanceTick(
  db: PrismaClient,
  backupFolder: string,
  now: Date,
  attempts: Map<MaintenanceKind, number>,
  cfg: ScheduleConfig = DEFAULT_SCHEDULE,
): Promise<MaintenanceResult[]> {
  const latest = async (kind: MaintenanceKind, statuses: string[]) =>
    (
      await db.maintenanceRun.findFirst({
        where: { kind, status: { in: statuses } },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
      })
    )?.startedAt ?? null;

  const backup = await latest("backup", ["ok", "skipped"]);
  const verifiedOk = await latest("verify", ["ok"]);
  const verifyFailed = await latest("verify", ["failed"]);
  const failedRetry = verifyFailed ? new Date(verifyFailed.getTime() - (cfg.verifyEveryDays - 1) * DAY_MS) : null;
  const verify = [verifiedOk, failedRetry].reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);

  const results: MaintenanceResult[] = [];
  for (const kind of dueMaintenance(now, { backup, verify }, cfg)) {
    const tried = attempts.get(kind);
    if (tried !== undefined && now.getTime() - tried < RETRY_AFTER_MS) continue;
    attempts.set(kind, now.getTime());
    const r = kind === "backup" ? await runBackup(db, backupFolder, now) : await runVerify(db, backupFolder, now);
    results.push({ kind, status: r.status, file: r.file ? path.basename(r.file) : null, detail: r.detail ?? null });
  }
  return results;
}
