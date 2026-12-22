import type { PrismaClient } from "@/generated/prisma/client";
import { addDays, etDate } from "@/lib/et-date";
import { EARNINGS_BACK_DAYS, ingestEarningsHistory, recorded, type IngestResult } from "@/lib/ingest/ingest";
import type { EarningsEventInput, MarketDataProvider } from "@/lib/ingest/types";
import { UNIVERSE_V2 } from "@/lib/research/universe";
import { NOT_CONNECTED } from "@/lib/worker/tick";

// `npm run earnings`: past results for the watchlist, and a check of how far
// back Robinhood's calendar goes. You run both; the worker never does.

/** Robinhood's longest calendar window, in days, both ends included. */
export const WINDOW_DAYS = 31;
/** Four windows, about four months: long enough to hold every company's last quarterly report. */
export const BACKFILL_WINDOWS = 4;

export interface Window { from: string; through: string }

/**
 * The backfill's windows, newest first. They end the day before the worker's
 * own fetch begins, so the two never write the same dates.
 */
export function backfillWindows(now: Date): Window[] {
  const last = addDays(etDate(now), -EARNINGS_BACK_DAYS - 1);
  return Array.from({ length: BACKFILL_WINDOWS }, (_, i) => {
    const through = addDays(last, -i * WINDOW_DAYS);
    return { from: addDays(through, 1 - WINDOW_DAYS), through };
  });
}

async function watchlist(db: PrismaClient): Promise<string[]> {
  return (await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true }, orderBy: { symbol: "asc" } })).map((s) => s.symbol);
}

export interface WindowResult { window: Window; result: IngestResult | null }

/**
 * Fetches the watchlist's reports from the last four months. Safe to rerun. A
 * failed window doesn't stop the others, unless Robinhood isn't connected.
 * `result` is null for a window that was skipped.
 */
export async function backfillEarnings(
  db: PrismaClient, provider: MarketDataProvider, now: Date, onWindow: (r: WindowResult) => void = () => {},
): Promise<WindowResult[]> {
  const symbols = await watchlist(db);
  const out: WindowResult[] = [];
  if (symbols.length === 0) return out;
  const queue = backfillWindows(now);
  let offline = false;
  while (queue.length) {
    const window = queue.shift()!;
    const entry: WindowResult = { window, result: null };
    if (!offline) {
      const { next, ...result } = await ingestEarningsHistory(db, { provider, now, symbols, window });
      entry.result = result;
      if (result.error?.startsWith(NOT_CONNECTED)) offline = true;
      // Cut short: ask for the rest. `next` is always later than `from`, so this ends.
      if (next !== null) queue.unshift({ from: next, through: window.through });
    }
    out.push(entry);
    onWindow(entry);
  }
  return out;
}

/** Late October to late November, when most companies report the third quarter. */
const SEASON = { from: "-10-20", through: "-11-19" };
/** Years of price history Dawn stores for research. */
export const CHECK_YEARS = 5;

export interface CheckRow {
  label: string;
  window: Window;
  /** Symbols asked about, and how many had a report. */
  asked: number;
  symbols: number;
  reports: number;
  withBoth: number;
  withTiming: number;
  cutShort: boolean;
  error: string | null;
  costUsd: number | null;
}

/** Counts only: this must never hold a result, a date or a symbol. */
function count(events: readonly EarningsEventInput[]) {
  return {
    symbols: new Set(events.map((e) => e.symbol)).size, reports: events.length,
    withBoth: events.filter((e) => e.epsEstimate !== null && e.epsActual !== null).length,
    withTiming: events.filter((e) => e.timing !== null).length,
  };
}

/**
 * How far back the calendar goes, how often numbers are missing, and whether
 * `many` symbols fit in one request. Past dates are asked about watchlist
 * stocks only, leaving out any on the research list, so their results stay
 * unseen until a test is written down. `many` is asked about future dates only.
 */
export async function checkEarningsHistory(
  db: PrismaClient, provider: MarketDataProvider, now: Date, many: readonly string[], onRow: (r: CheckRow) => void = () => {},
): Promise<CheckRow[]> {
  const today = etDate(now);
  const watched = (await watchlist(db)).filter((s) => !UNIVERSE_V2.includes(s));
  const year = Number(today.slice(0, 4));
  const newest = `${year}${SEASON.through}` < today ? year : year - 1;
  const asks = [
    ...Array.from({ length: CHECK_YEARS + 1 }, (_, i) => ({ label: `${newest - i}`, symbols: watched, window: { from: `${newest - i}${SEASON.from}`, through: `${newest - i}${SEASON.through}` } })),
    { label: `next ${WINDOW_DAYS} days`, symbols: [...many], window: { from: addDays(today, 1), through: addDays(today, WINDOW_DAYS) } },
  ].filter((a) => a.symbols.length > 0);
  const out: CheckRow[] = [];
  for (const { label, symbols, window } of asks) {
    let counts = { symbols: 0, reports: 0, withBoth: 0, withTiming: 0 }, cutShort = false;
    const result = await recorded(db, "earnings-check", provider, now, async () => {
      if (!provider.getEarnings) throw new Error(`The ${provider.name} provider has no earnings calendar.`);
      const calendar = await provider.getEarnings(symbols, window);
      counts = count(calendar.events);
      cutShort = calendar.through < window.through;
      return { written: 0, rejected: [] };
    });
    const row = { label, window, asked: symbols.length, ...counts, cutShort, error: result.error ?? null, costUsd: result.costUsd ?? null };
    out.push(row);
    onRow(row);
    if (result.error?.startsWith(NOT_CONNECTED)) break;
  }
  return out;
}
