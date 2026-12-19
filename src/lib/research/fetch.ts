import type { PrismaClient } from "@/generated/prisma/client";
import type { PriceBar } from "@/lib/indicators";
import { ingestDailyBars, type IngestResult } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { etParts } from "@/lib/worker/schedule";
import { NOT_CONNECTED } from "@/lib/worker/tick";
import type { Series } from "./crosscheck";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back research history goes: Robinhood's longest daily span. */
export const HISTORY_DAYS = 5 * 365;
/** Symbols per Claude CLI run. */
export const CHUNK = 10;
/** A symbol whose stored history starts within this many days of the 5-year mark counts as complete. */
const START_SLACK_DAYS = 14;
/** ...and whose latest bar is this recent. */
const RECENT_DAYS = 7;

/** Splits `items` into runs of at most `size`. */
export function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("Chunk size must be a positive integer.");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The symbols that still need fetching: no bars, or history that starts too late or ends too early. */
export async function needsHistory(db: PrismaClient, symbols: readonly string[], now: Date): Promise<string[]> {
  const rows = await db.bar.groupBy({
    by: ["symbol"],
    where: { interval: "day", symbol: { in: [...symbols] } },
    _min: { ts: true },
    _max: { ts: true },
  });
  const have = new Map(rows.map((r) => [r.symbol, r]));
  const startBy = now.getTime() - (HISTORY_DAYS - START_SLACK_DAYS) * DAY_MS;
  const endFrom = now.getTime() - RECENT_DAYS * DAY_MS;
  return symbols.filter((s) => {
    const r = have.get(s);
    return !r || !r._min.ts || !r._max.ts || r._min.ts.getTime() > startBy || r._max.ts.getTime() < endFrom;
  });
}

export interface ChunkResult { symbols: string[]; result: IngestResult | null; skipped: boolean }

/**
 * Fetches 5 years of daily bars for `symbols`, CHUNK at a time, each chunk one
 * provider call recorded as a "research-bars" run (never "bars", which the
 * worker's schedule reads). A failed chunk doesn't stop the others, unless
 * Robinhood isn't connected, when the rest would fail the same way.
 * `onChunk` hears about each chunk as soon as it's done, so progress shows.
 */
export async function fetchResearchHistory(
  db: PrismaClient, provider: MarketDataProvider, now: Date, symbols: readonly string[],
  onChunk: (c: ChunkResult) => void = () => {},
): Promise<ChunkResult[]> {
  const range = { from: new Date(now.getTime() - HISTORY_DAYS * DAY_MS), to: now };
  const out: ChunkResult[] = [];
  let offline = false;
  for (const chunk of chunks(symbols)) {
    if (offline) {
      const c = { symbols: chunk, result: null, skipped: true };
      out.push(c);
      onChunk(c);
      continue;
    }
    const result = await ingestDailyBars(db, { provider, now, symbols: chunk, range, kind: "research-bars" });
    if (result.error?.startsWith(NOT_CONNECTED)) offline = true;
    const c = { symbols: chunk, result, skipped: false };
    out.push(c);
    onChunk(c);
  }
  return out;
}

/**
 * Completed daily bars for `symbols`: dates strictly before `now`'s ET
 * calendar date, oldest first, as the screen uses them.
 */
export async function loadSeries(db: PrismaClient, symbols: readonly string[], now: Date): Promise<Series[]> {
  const boundary = new Date(etParts(now).date + "T00:00:00.000Z");
  const rows = await db.bar.findMany({
    where: { interval: "day", symbol: { in: [...symbols] }, ts: { lt: boundary } },
    orderBy: [{ symbol: "asc" }, { ts: "asc" }],
    select: { symbol: true, ts: true, open: true, high: true, low: true, close: true, volume: true },
  });
  const by = new Map<string, PriceBar[]>(symbols.map((s) => [s, []]));
  for (const r of rows) by.get(r.symbol)?.push({ ts: r.ts, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume });
  return symbols.map((symbol) => ({ symbol, bars: by.get(symbol) ?? [] }));
}
