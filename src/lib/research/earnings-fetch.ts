import type { PrismaClient } from "@/generated/prisma/client";
import { addDays } from "@/lib/et-date";
import { pastReports, recorded, type IngestResult } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { NOT_CONNECTED } from "@/lib/worker/tick";
import { EARNINGS_V1, type Report } from "./earnings-v1";
import { LEARN_V2 } from "./universe";

// The learn group's past earnings results, for earnings-v1. They live in their
// own tables, and only the learn group can be fetched or loaded here.

/** Names the stocks a stored window covers, so another group's windows never count for this one. */
export const LEARN_GROUP = "universe-v2-learn";
/** Robinhood's longest calendar window, in days, both ends included. */
const WINDOW_DAYS = 31;

export interface Window { from: string; through: string }

/** The parts of the test's dates not covered by `done`, oldest first, each at most 31 days. */
export function missingWindows(done: readonly Window[], span: Window = EARNINGS_V1): Window[] {
  const out: Window[] = [];
  let next = span.from;
  const fill = (through: string) => {
    while (next <= through) {
      const end = addDays(next, WINDOW_DAYS - 1);
      out.push({ from: next, through: end < through ? end : through });
      next = addDays(out.at(-1)!.through, 1);
    }
  };
  for (const w of [...done].sort((a, b) => (a.from < b.from ? -1 : 1))) {
    if (w.from > span.through) break;
    fill(addDays(w.from, -1));
    if (w.through >= next) next = addDays(w.through, 1);
  }
  fill(span.through);
  return out;
}

async function stored(db: PrismaClient) {
  const rows = await db.researchEarningsWindow.findMany({ where: { group: LEARN_GROUP }, orderBy: { fromDate: "asc" } });
  return { windows: rows.map((r) => ({ from: r.fromDate, through: r.throughDate })), rejected: rows.reduce((n, r) => n + r.rejected, 0) };
}

/** What `npm run research:earnings-fetch` still has to ask for. */
export async function windowsToFetch(db: PrismaClient): Promise<Window[]> {
  return missingWindows((await stored(db)).windows);
}

export interface FetchedWindow { window: Window; result: IngestResult | null }

/**
 * Fetches every missing window, one request each. Reports and the window they
 * came from are saved together, so a rerun asks only for what's missing. A
 * failed window doesn't stop the others, unless Robinhood isn't connected.
 * `result` is null for a window that was skipped.
 */
export async function fetchResearchEarnings(
  db: PrismaClient, provider: MarketDataProvider, clock: () => Date, onWindow: (w: FetchedWindow) => void = () => {},
): Promise<FetchedWindow[]> {
  const symbols = [...LEARN_V2];
  const queue = await windowsToFetch(db);
  const out: FetchedWindow[] = [];
  let offline = false;
  while (queue.length) {
    const window = queue.shift()!;
    const entry: FetchedWindow = { window, result: null };
    if (!offline) {
      const now = clock();
      entry.result = await recorded(db, "research-earnings", provider, now, async () => {
        const { events, rejected, through } = await pastReports(provider, symbols, window);
        const key = { group: LEARN_GROUP, fromDate: window.from };
        const covered = { throughDate: through, rejected: rejected.length, fetchedAt: now };
        await db.$transaction([
          db.researchEarnings.deleteMany({ where: { symbol: { in: symbols }, reportDate: { gte: window.from, lte: through } } }),
          db.researchEarnings.createMany({ data: events.map((e) => ({
            symbol: e.symbol, reportDate: e.reportDate, timing: e.timing, fiscalYear: e.fiscalYear, fiscalQuarter: e.fiscalQuarter,
            epsEstimate: e.epsEstimate, epsActual: e.epsActual, fetchedAt: now,
          })) }),
          db.researchEarningsWindow.upsert({ where: { group_fromDate: key }, create: { ...key, ...covered }, update: covered }),
        ]);
        // Cut short: ask for the rest. It always starts later, so this ends.
        if (through < window.through) queue.unshift({ from: addDays(through, 1), through: window.through });
        return { written: events.length, rejected };
      });
      if (entry.result.error?.startsWith(NOT_CONNECTED)) offline = true;
    }
    out.push(entry);
    onWindow(entry);
  }
  return out;
}

/** The learn group's stored reports. Refuses while any window is missing, because part of the data would be an early look. */
export async function loadReports(db: PrismaClient): Promise<{ reports: Map<string, Report[]>; rejected: number }> {
  const { windows, rejected } = await stored(db);
  const missing = missingWindows(windows);
  if (missing.length) throw new Error(`${missing.length} window${missing.length === 1 ? "" : "s"} of earnings results still missing. Run npm run research:earnings-fetch first.`);
  const rows = await db.researchEarnings.findMany({
    where: { symbol: { in: [...LEARN_V2] } }, orderBy: [{ symbol: "asc" }, { reportDate: "asc" }],
    select: { symbol: true, reportDate: true, timing: true, epsEstimate: true, epsActual: true },
  });
  const reports = new Map<string, Report[]>();
  for (const { symbol, ...r } of rows) reports.set(symbol, [...(reports.get(symbol) ?? []), r]);
  return { reports, rejected };
}
