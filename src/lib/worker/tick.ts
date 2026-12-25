import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import { openEntries } from "@/lib/execution/entries";
import { candlesToAsk, ingestCandles } from "@/lib/ingest/candles";
import { ingestDailyBars, ingestEarnings, ingestPortfolio, ingestQuotes, type IngestResult } from "@/lib/ingest/ingest";
import { pickSymbols, splitSuspects } from "@/lib/picks/prices";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { MANUAL_PREFIX, runBackup, runVerify } from "@/lib/backup/backup";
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
/** Repeated failures double the wait, up to this. */
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
/** What `attempts` is keyed by: each job, plus the new-symbol backfill on its own. */
export type AttemptKey = JobKind | "backfill";
/** The last attempt at a job, and how many attempts in a row have failed. */
export interface Attempt {
  at: number;
  failures: number;
}
/**
 * How the bridge's error starts when the Claude CLI made no Robinhood call at
 * all, which means the server isn't connected (src/lib/broker/cli-bridge.ts).
 * Every other Robinhood job would fail the same way, so the tick stops there.
 */
export const NOT_CONNECTED = "No Robinhood tool was called";

/** How long to wait after `failures` failed attempts in a row: 5, 10, 20, 40, then 60 minutes. */
export function retryAfterMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(RETRY_AFTER_MS * 2 ** (failures - 1), MAX_RETRY_AFTER_MS);
}
/** How far back the first bar fetch goes; the backtest gate needs years of history. */
const BACKFILL_DAYS = 3 * 365;
/** Later fetches re-read two weeks before the newest bar, which also repairs a missed day or a revised bar. */
const REFRESH_DAYS = 14;

async function lastSuccess(db: PrismaClient, kind: JobKind): Promise<Date | null> {
  const run = await db.ingestRun.findFirst({
    where: { kind, status: { in: ["ok", "partial"] } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}

/** Each symbol's newest stored daily bar, or null with none. */
async function newestBars(db: PrismaClient, symbols: string[]): Promise<Map<string, Date | null>> {
  const rows = await db.bar.groupBy({ by: ["symbol"], where: { interval: "day", symbol: { in: symbols } }, _max: { ts: true } });
  const have = new Map(rows.map((row) => [row.symbol, row._max.ts]));
  return new Map(symbols.map((symbol) => [symbol, have.get(symbol) ?? null]));
}

/**
 * Symbols the screen can't use as they are: no bars at all, or bars that end
 * before SPY's. The second happens when a stock with old stored bars joins the
 * watchlist: one added back after a while, or one from the research lists.
 */
function behind(newest: Map<string, Date | null>): string[] {
  const spy = newest.get("SPY");
  return [...newest].filter(([, ts]) => ts === null || (spy && ts < spy)).map(([symbol]) => symbol);
}

/**
 * Where a bar fetch for these symbols starts: years back when one has no bars,
 * otherwise two weeks before the oldest of their newest bars, so no gap is left.
 */
function barsFrom(newest: Map<string, Date | null>, symbols: string[], now: Date): Date {
  const backfill = now.getTime() - BACKFILL_DAYS * DAY_MS;
  const ends = symbols.map((symbol) => newest.get(symbol)?.getTime() ?? null);
  if (ends.includes(null)) return new Date(backfill);
  const oldest = Math.min(now.getTime(), ...(ends as number[]));
  return new Date(Math.max(backfill, oldest - REFRESH_DAYS * DAY_MS));
}

/** Symbols in the latest portfolio snapshot. */
async function heldSymbols(db: PrismaClient): Promise<string[]> {
  const snap = await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, select: { positions: { select: { symbol: true } } } });
  return snap?.positions.map((p) => p.symbol) ?? [];
}

/** The symbols every refresh covers: the watchlist, plus SPY for the benchmark. */
export async function refreshSymbols(db: PrismaClient): Promise<string[]> {
  const rows = await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } });
  return [...new Set([...rows.map((s) => s.symbol), "SPY"])];
}

/**
 * Quotes and the portfolio once, now, whatever the schedule says: one Claude CLI
 * run for both, as in a normal tick. For `npm run refresh`, to see fresh data
 * or run the unknown-order check outside the refresh window (weekends).
 * The portfolio is skipped if the quotes run couldn't reach Robinhood, since
 * it would fail the same way.
 */
export async function refreshNow(db: PrismaClient, provider: MarketDataProvider, now: Date): Promise<IngestResult[]> {
  const symbols = await refreshSymbols(db);
  provider.combineNextQuotesWithPortfolio?.();
  const quotes = await ingestQuotes(db, { provider, now, symbols });
  if (quotes.error?.startsWith(NOT_CONNECTED)) return [quotes];
  return [quotes, await ingestPortfolio(db, { provider, now })];
}

/**
 * One pass of the worker: runs every job that is due, one after another.
 * `attempts` remembers recent attempts across ticks so a failing job retries
 * every few minutes instead of every tick; `backfilled` remembers which
 * symbols that were missing bars have already been asked about.
 */
export async function tick(
  db: PrismaClient,
  provider: MarketDataProvider,
  now: Date,
  attempts: Map<AttemptKey, Attempt>,
  backfilled: Set<string> = new Set(),
  cfg: ScheduleConfig = DEFAULT_SCHEDULE,
): Promise<IngestResult[]> {
  const last = {
    bars: await lastSuccess(db, "bars"),
    quotes: await lastSuccess(db, "quotes"),
    portfolio: await lastSuccess(db, "portfolio"),
    earnings: await lastSuccess(db, "earnings"),
  };
  const symbols = await refreshSymbols(db);
  const results: IngestResult[] = [];
  const due = dueJobs(now, last, cfg);
  // Daily bars also cover the stocks your own picks are scored on, and the ones Dawn bought, whose past prices
  // show a stock split. Quotes and the rest don't.
  const barSymbols = [...new Set([...symbols, ...(await pickSymbols(db, now)), ...(await openEntries(db)).map((e) => e.entry.symbol)])];
  const newest = await newestBars(db, barSymbols);
  // A job that just ran successfully isn't due again until its interval
  // passes, so only failures hold a job back here.
  const retryOk = (kind: AttemptKey) => {
    const tried = attempts.get(kind);
    return tried === undefined || now.getTime() - tried.at >= retryAfterMs(tried.failures);
  };
  const record = (kind: AttemptKey, failed: boolean) => {
    const failures = failed ? (attempts.get(kind)?.failures ?? 0) + 1 : 0;
    attempts.set(kind, { at: now.getTime(), failures });
  };
  let notConnected = false;
  const finished = (kind: AttemptKey, result: IngestResult) => {
    record(kind, result.status === "failed");
    if (result.error?.startsWith(NOT_CONNECTED)) notConnected = true;
    results.push(result);
  };

  // A symbol added since the last bar run has no history, or an old one, so the
  // screen can't use it. Fetch just those symbols now instead of waiting for the
  // next scheduled run. Only when that run isn't due (it backfills everything
  // anyway), so a backfill can never stand in for a missed scheduled refresh.
  // Each symbol is tried once per worker process unless the whole run failed,
  // so a ticker Robinhood doesn't know isn't asked for every few minutes; the
  // scheduled runs still include it. Once it has caught up, or left the
  // watchlist, it can be asked for again.
  const lagging = behind(newest);
  for (const symbol of backfilled) if (!lagging.includes(symbol)) backfilled.delete(symbol);
  if (!due.includes("bars") && retryOk("backfill")) {
    const missing = lagging.filter((symbol) => !backfilled.has(symbol));
    if (missing.length > 0) {
      const result = await ingestDailyBars(db, { provider, now, symbols: missing, range: { from: barsFrom(newest, missing, now), to: now } });
      if (result.status !== "failed") missing.forEach((symbol) => backfilled.add(symbol));
      finished("backfill", result);
    }
  }

  const ready = due.filter(retryOk);
  // Quotes and the portfolio due together share one Claude CLI run.
  if (ready.includes("quotes") && ready.includes("portfolio")) provider.combineNextQuotesWithPortfolio?.();
  // The 1D and 1W charts' candles go along with the quotes. After a failed quotes run
  // the next try goes without them, in case they had something to do with it.
  const candles = ready.includes("quotes") && !attempts.get("quotes")?.failures ? await candlesToAsk(db, symbols, now) : null;
  if (ready.includes("quotes")) provider.candlesWithNextQuotes?.(symbols, candles);
  for (const kind of ready) {
    if (notConnected) {
      // Every Robinhood job would fail the same way; count it as a failed
      // attempt so it backs off too, without starting another CLI run.
      record(kind, true);
      continue;
    }
    if (kind === "bars") {
      const result = await ingestDailyBars(db, { provider, now, symbols: barSymbols, range: { from: barsFrom(newest, barSymbols, now), to: now } });
      finished(kind, result);
      // A possible split among your picks: fetch that stock's whole history again, so all of it is on one scale.
      const suspects = result.status === "failed" ? new Map<string, Date>() : await splitSuspects(db);
      if (suspects.size > 0) {
        const from = new Date(Math.min(...[...suspects.values()].map((d) => d.getTime())));
        results.push(await ingestDailyBars(db, { provider, now, symbols: [...suspects.keys()], range: { from, to: now } }));
      }
    } else if (kind === "earnings") {
      // Held symbols too, so a position's next report shows even off the watchlist.
      finished(kind, await ingestEarnings(db, { provider, now, symbols: [...new Set([...symbols, ...(await heldSymbols(db))])] }));
    } else if (kind === "quotes") {
      finished(kind, await ingestQuotes(db, { provider, now, symbols }));
    } else {
      finished(kind, await ingestPortfolio(db, { provider, now }));
    }
  }
  // Last, once the prices and the account are saved. A failed quotes run already says why there are none.
  if (candles && provider.takeCandles && results.some((r) => r.kind === "quotes" && r.status !== "failed")) {
    results.push(await ingestCandles(db, { provider, now, symbols, window: candles }));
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
  // A copy made by hand doesn't stand in for the nightly one: it's kept for less time.
  const notManual = { OR: [{ file: null }, { file: { not: { startsWith: MANUAL_PREFIX } } }] };
  const latest = async (kind: MaintenanceKind, statuses: string[]) =>
    (
      await db.maintenanceRun.findFirst({
        where: { kind, status: { in: statuses }, ...(kind === "backup" ? notManual : {}) },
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
