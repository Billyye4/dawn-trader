import type { PrismaClient } from "@/generated/prisma/client";
import { savePlanReadings, tokenColumns } from "@/lib/claude-usage/store";
import { addDays, etDate } from "@/lib/et-date";
import { brokerOrderRow, linkOwnOrders } from "@/lib/execution/link";
import { stopOnUnknownOrders } from "@/lib/kill-switch";
import { readPast, saveSplit } from "@/lib/splits/store";
import {
  barSchema,
  earningsEventSchema,
  etDateSchema,
  type EarningsEventInput,
  portfolioSchema,
  quoteSchema,
  type DateRange,
  type MarketDataProvider,
  type OrderInput,
} from "./types";

// Ingest pulls from a provider and writes to SQLite. No model is involved.
// Every row is validated before it is written; a bad row is skipped and counted,
// never "fixed". Writes are upserts on the natural key, so a rerun is harmless.

// "research-bars" is history for the research list (src/lib/research/universe.ts).
// It has its own kind so it never counts as the worker's scheduled bars run.
// "candles" is the 1D chart's (candles.ts). It rides along with a quotes run,
// so its cost is in that run's row.
// "earnings-history" and "earnings-check" (npm run earnings) are apart from
// "earnings" for the same reason: only that one refreshes the checklist's dates.
// "research-earnings" is the research list's results (npm run research:earnings-fetch).
export type IngestKind = "bars" | "quotes" | "portfolio" | "candles" | "research-bars" | "earnings" | "earnings-history" | "earnings-check" | "research-earnings";
export type IngestStatus = "ok" | "partial" | "failed";

export interface Rejection {
  symbol?: string;
  reason: string;
}

export interface IngestResult {
  runId: number;
  kind: IngestKind;
  status: IngestStatus;
  written: number;
  rejected: Rejection[];
  error?: string;
  /** Claude usage for this run, if the provider reports it. */
  costUsd?: number | null;
  /** Something you should look at even though the run succeeded, e.g. an order Dawn didn't place. */
  alert?: string;
}

/** Allowed clock difference between the broker and this machine. */
const CLOCK_SKEW_MS = 60_000;
const BATCH = 500;

async function watchlist(db: PrismaClient): Promise<string[]> {
  const rows = await db.symbol.findMany({
    where: { onWatchlist: true },
    select: { symbol: true },
    orderBy: { symbol: "asc" },
  });
  return rows.map((r) => r.symbol);
}

/** The symbol of a row that failed validation, if it has a usable one. */
function symbolOf(item: unknown): string | undefined {
  const s = (item as { symbol?: unknown } | null)?.symbol;
  return typeof s === "string" ? s.slice(0, 12) : undefined;
}

function describe(issues: { message: string }[]): string {
  return issues.map((i) => i.message).join("; ");
}

function summarize(rejected: Rejection[]): string | null {
  if (rejected.length === 0) return null;
  const shown = rejected
    .slice(0, 5)
    .map((r) => (r.symbol ? `${r.symbol}: ${r.reason}` : r.reason));
  const more = rejected.length > 5 ? ` (+${rejected.length - 5} more)` : "";
  return shown.join(" | ") + more;
}

/**
 * Records the run, runs `work`, then records how it went. A thrown error marks
 * the run failed and is returned, not rethrown, so one bad job can't stop the worker.
 */
export async function recorded(
  db: PrismaClient,
  kind: IngestKind,
  provider: MarketDataProvider,
  now: Date,
  work: () => Promise<{ written: number; rejected: Rejection[]; alert?: string }>,
): Promise<IngestResult> {
  const run = await db.ingestRun.create({
    data: { kind, provider: provider.name, startedAt: now, status: "running" },
  });
  provider.drainCost?.(); // start this run's cost from zero
  provider.drainUsage?.();
  const cost = () => (provider.drainCost ? provider.drainCost() : null);
  const tokens = async () => {
    const usage = provider.drainUsage?.();
    await savePlanReadings(db, usage?.plan ?? []);
    return tokenColumns(usage?.tokens);
  };
  try {
    const { written, rejected, alert } = await work();
    const costUsd = cost();
    const status: IngestStatus = rejected.length === 0 ? "ok" : "partial";
    await db.ingestRun.update({
      where: { id: run.id },
      data: {
        finishedAt: new Date(),
        status,
        written,
        rejected: rejected.length,
        costUsd,
        ...(await tokens()),
        detail: [alert, summarize(rejected)].filter(Boolean).join(" | ") || null,
      },
    });
    return { runId: run.id, kind, status, written, rejected, costUsd, ...(alert ? { alert } : {}) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const costUsd = cost();
    await db.ingestRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), status: "failed", costUsd, ...(await tokens()), detail: error.slice(0, 500) },
    });
    return { runId: run.id, kind, status: "failed", written: 0, rejected: [], error, costUsd };
  }
}

async function ensureSymbols(db: PrismaClient, symbols: string[]): Promise<void> {
  for (const symbol of symbols) {
    await db.symbol.upsert({
      where: { symbol },
      create: { symbol, onWatchlist: false },
      update: {},
    });
  }
}

export interface IngestOptions {
  provider: MarketDataProvider;
  /** Defaults to the watchlist. */
  symbols?: string[];
  now?: Date;
}

export async function ingestDailyBars(
  db: PrismaClient,
  options: IngestOptions & { range: DateRange; kind?: "bars" | "research-bars" },
): Promise<IngestResult> {
  const now = options.now ?? new Date();
  const { provider, range } = options;
  return recorded(db, options.kind ?? "bars", provider, now, async () => {
    const symbols = options.symbols ?? (await watchlist(db));
    if (symbols.length === 0) return { written: 0, rejected: [] };
    await ensureSymbols(db, symbols);
    const asked = new Set(symbols);

    const raw = await provider.getDailyBars(symbols, range);
    const rejected: Rejection[] = [];
    const valid = [];
    for (const item of raw) {
      const parsed = barSchema.safeParse(item);
      if (!parsed.success) {
        rejected.push({ symbol: symbolOf(item), reason: describe(parsed.error.issues) });
      } else if (!asked.has(parsed.data.symbol)) {
        rejected.push({ symbol: parsed.data.symbol, reason: "symbol was not requested" });
      } else if (parsed.data.ts.getTime() > now.getTime() + CLOCK_SKEW_MS) {
        rejected.push({ symbol: parsed.data.symbol, reason: "bar starts in the future" });
      } else {
        valid.push(parsed.data);
      }
    }

    // One answer covers many symbols, so one left out of it would otherwise go unnoticed.
    const got = new Set(valid.map((b) => b.symbol));
    for (const symbol of symbols) {
      if (!got.has(symbol) && !rejected.some((r) => r.symbol === symbol)) rejected.push({ symbol, reason: "no daily bars returned" });
    }

    // A stock split changes past prices too, so they're compared before anything is overwritten.
    const heldBack = await followSplits(db, valid, now);
    rejected.push(...heldBack);
    const back = new Set(heldBack.map((r) => r.symbol));
    const usable = valid.filter((b) => !back.has(b.symbol));

    const fetchedAt = now;
    for (let i = 0; i < usable.length; i += BATCH) {
      await db.$transaction(
        usable.slice(i, i + BATCH).map((b) => {
          const values = {
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
            fetchedAt,
          };
          return db.bar.upsert({
            where: { symbol_interval_ts: { symbol: b.symbol, interval: b.interval, ts: b.ts } },
            create: { symbol: b.symbol, interval: b.interval, ts: b.ts, ...values },
            update: values,
          });
        }),
      );
    }
    return { written: usable.length, rejected };
  });
}

/**
 * Saves any split these bars show, which moves the stock's stored bars to the
 * new scale. Returns the stocks whose new bars can't be written now: mixing two
 * scales would look like a crash, so they keep their old bars.
 */
async function followSplits(db: PrismaClient, bars: readonly { symbol: string; ts: Date; close: number }[], now: Date): Promise<Rejection[]> {
  const held: Rejection[] = [];
  for (const [symbol, fetched] of Map.groupBy(bars, (b) => b.symbol)) {
    const times = fetched.map((b) => b.ts.getTime());
    const stored = await db.bar.findMany({
      where: { symbol, interval: "day", ts: { gte: new Date(Math.min(...times)), lte: new Date(Math.max(...times)) } }, select: { ts: true, close: true }, orderBy: { ts: "asc" },
    });
    const past = await readPast(db, symbol, stored, fetched, now);
    if (past.kind === "behind") held.push({ symbol, reason: "past prices don't show its stock split yet" });
    if (past.kind === "odd") held.push({ symbol, reason: "past prices changed in a way no stock split explains" });
    if (past.kind === "split" && !(await saveSplit(db, symbol, past.ratio, "prices", stored, now))) {
      held.push({ symbol, reason: "a stock split couldn't be saved yet" });
    }
  }
  return held;
}

export async function ingestQuotes(
  db: PrismaClient,
  options: IngestOptions,
): Promise<IngestResult> {
  const now = options.now ?? new Date();
  const { provider } = options;
  return recorded(db, "quotes", provider, now, async () => {
    const symbols = options.symbols ?? (await watchlist(db));
    if (symbols.length === 0) return { written: 0, rejected: [] };
    await ensureSymbols(db, symbols);
    const asked = new Set(symbols);

    const raw = await provider.getQuotes(symbols);
    const rejected: Rejection[] = [];
    const valid = [];
    for (const item of raw) {
      const parsed = quoteSchema.safeParse(item);
      if (!parsed.success) {
        rejected.push({ symbol: symbolOf(item), reason: describe(parsed.error.issues) });
      } else if (!asked.has(parsed.data.symbol)) {
        rejected.push({ symbol: parsed.data.symbol, reason: "symbol was not requested" });
      } else if (parsed.data.ts.getTime() > now.getTime() + CLOCK_SKEW_MS) {
        rejected.push({ symbol: parsed.data.symbol, reason: "quote is from the future" });
      } else {
        valid.push(parsed.data);
      }
    }
    const got = new Set(valid.map((q) => q.symbol));
    for (const symbol of symbols) {
      if (!got.has(symbol) && !rejected.some((r) => r.symbol === symbol)) {
        rejected.push({ symbol, reason: "no quote returned" });
      }
    }

    await db.$transaction(
      valid.map((q) => {
        const values = {
          last: q.last,
          bid: q.bid,
          ask: q.ask,
          previousClose: q.previousClose,
          fetchedAt: now,
        };
        return db.quote.upsert({
          where: { symbol_ts: { symbol: q.symbol, ts: q.ts } },
          create: { symbol: q.symbol, ts: q.ts, ...values },
          update: values,
        });
      }),
    );
    return { written: valid.length, rejected };
  });
}

export async function ingestPortfolio(
  db: PrismaClient,
  options: Omit<IngestOptions, "symbols">,
): Promise<IngestResult> {
  const now = options.now ?? new Date();
  const { provider } = options;
  return recorded(db, "portfolio", provider, now, async () => {
    const parsed = portfolioSchema.safeParse(await provider.getPortfolio());
    if (!parsed.success) {
      // A portfolio is all or nothing: half a snapshot would show wrong totals.
      return { written: 0, rejected: [{ reason: describe(parsed.error.issues) }] };
    }
    const p = parsed.data;
    const symbols = p.positions.map((x) => x.symbol);
    if (new Set(symbols).size !== symbols.length) {
      return { written: 0, rejected: [{ reason: "a symbol appears twice in positions" }] };
    }
    const existing = await db.portfolioSnapshot.findUnique({ where: { ts: p.ts } });
    if (existing) return { written: 0, rejected: [] };

    await db.portfolioSnapshot.create({
      data: {
        ts: p.ts,
        accountValue: p.accountValue,
        cash: p.cash,
        buyingPower: p.buyingPower,
        tradeApprovals: p.tradeApprovals ?? null,
        positions: { create: p.positions },
      },
    });
    const unexpected = p.orders ? await recordOrders(db, p.orders, now) : 0;
    const stopped = await stopOnUnknownOrders(db, now);
    const alert = unexpected > 0 ? `${unexpected} new order${unexpected === 1 ? "" : "s"} Dawn didn't place; see Today${stopped ? ". Kill switch turned on" : ""}` : undefined;
    return { written: 1, rejected: [], alert };
  });
}

/**
 * Upserts the account's orders by Robinhood's id and returns how many were new
 * and not placed by Dawn. A known order only gets its state and last-seen time
 * updated, so marking it seen sticks. A new one that is clearly an order Dawn
 * is in the middle of sending is linked to it instead of counting.
 */
export async function recordOrders(db: PrismaClient, orders: (OrderInput & { limitCents?: number | null })[], now: Date): Promise<number> {
  await linkOwnOrders(db, orders, now);
  let unexpected = 0;
  for (const o of orders) {
    const existing = await db.brokerOrder.findUnique({ where: { brokerId: o.brokerId }, select: { placedByDawn: true } });
    if (existing) {
      await db.brokerOrder.update({ where: { brokerId: o.brokerId }, data: { state: o.state, lastSeenAt: now } });
      continue;
    }
    await db.brokerOrder.create({ data: brokerOrderRow(o, now) });
    unexpected++;
  }
  return unexpected;
}

/** Days of past reports each earnings fetch re-reads, so the inbox's dry runs of the last week's suggestions are covered. */
export const EARNINGS_BACK_DAYS = 7;
/**
 * Days ahead each fetch covers: with the days back, 31 days, one calendar call.
 * It leaves room for the longest blackout (14 days) on a Tuesday after a
 * Monday holiday, when the newest fetch is Friday's.
 */
export const EARNINGS_AHEAD_DAYS = 23;

/**
 * The rows to store for these reports, with their results. A result Dawn
 * already has is kept when the new fetch doesn't have it, and so is the time it
 * was first seen, also when the same fiscal quarter's report date moved. A
 * report still to come can't have a result, so one claiming to is ignored.
 */
async function withResults(db: PrismaClient, events: readonly EarningsEventInput[], now: Date) {
  const stored = await db.earningsEvent.findMany({ where: { symbol: { in: [...new Set(events.map((e) => e.symbol))] } } });
  const today = etDate(now);
  return events.map((e) => {
    const before = stored.find((s) => s.symbol === e.symbol && s.reportDate === e.reportDate)
      ?? stored.find((s) => s.symbol === e.symbol && e.fiscalYear !== null && e.fiscalQuarter !== null
        && s.fiscalYear === e.fiscalYear && s.fiscalQuarter === e.fiscalQuarter);
    const epsActual = e.reportDate > today ? null : e.epsActual ?? before?.epsActual ?? null;
    return {
      ...e,
      fiscalYear: e.fiscalYear ?? before?.fiscalYear ?? null,
      fiscalQuarter: e.fiscalQuarter ?? before?.fiscalQuarter ?? null,
      epsEstimate: e.epsEstimate ?? before?.epsEstimate ?? null,
      epsActual,
      actualSeenAt: epsActual === null ? null : before?.actualSeenAt ?? now,
      fetchedAt: now,
    };
  });
}

/**
 * The earnings calendar for the symbols, from a week back to about three weeks
 * ahead. For each symbol whose data all checked out, the reports in that window
 * are replaced and its coverage is recorded. A symbol with any bad row keeps
 * its old coverage (which goes stale), so the checklist blocks it rather than
 * reading "no report" from data that failed validation.
 */
export async function ingestEarnings(db: PrismaClient, options: IngestOptions): Promise<IngestResult> {
  const now = options.now ?? new Date();
  const { provider } = options;
  return recorded(db, "earnings", provider, now, async () => {
    if (!provider.getEarnings) throw new Error(`The ${provider.name} provider has no earnings calendar.`);
    const symbols = options.symbols ?? (await watchlist(db));
    if (symbols.length === 0) return { written: 0, rejected: [] };
    const today = etDate(now);
    const window = { from: addDays(today, -EARNINGS_BACK_DAYS), through: addDays(today, EARNINGS_AHEAD_DAYS) };
    const calendar = await provider.getEarnings(symbols, window);
    const through = etDateSchema.safeParse(calendar.through);
    if (calendar.from !== window.from || !through.success || through.data < window.from || through.data > window.through) {
      throw new Error("The earnings calendar came back for a different window than asked.");
    }
    const asked = new Set(symbols);
    const rejected: Rejection[] = [];
    const bad = new Set<string>();
    let unattributed = false;
    const valid = new Map<string, EarningsEventInput>();
    for (const item of calendar.events) {
      const parsed = earningsEventSchema.safeParse(item);
      if (!parsed.success) {
        const symbol = symbolOf(item);
        rejected.push({ symbol, reason: describe(parsed.error.issues) });
        if (symbol && asked.has(symbol)) bad.add(symbol);
        else unattributed = true;
      } else if (!asked.has(parsed.data.symbol)) {
        rejected.push({ symbol: parsed.data.symbol, reason: "symbol was not requested" });
      } else if (parsed.data.reportDate < window.from || parsed.data.reportDate > through.data) {
        rejected.push({ symbol: parsed.data.symbol, reason: `report date ${parsed.data.reportDate} is outside the window asked for` });
        bad.add(parsed.data.symbol);
      } else {
        valid.set(`${parsed.data.symbol} ${parsed.data.reportDate}`, parsed.data);
      }
    }
    // A bad row we can't tie to a symbol could belong to any of them.
    const covered = unattributed ? [] : symbols.filter((symbol) => !bad.has(symbol));
    const coveredSet = new Set(covered);
    const events = await withResults(db, [...valid.values()].filter((e) => coveredSet.has(e.symbol)), now);
    await db.$transaction([
      db.earningsEvent.deleteMany({
        where: { symbol: { in: covered }, reportDate: { gte: window.from, lte: through.data } },
      }),
      db.earningsEvent.createMany({ data: events }),
      ...covered.map((symbol) => {
        const values = { fromDate: window.from, throughDate: through.data, fetchedAt: now };
        return db.earningsCoverage.upsert({ where: { symbol }, create: { symbol, ...values }, update: values });
      }),
    ]);
    if (unattributed) rejected.push({ reason: "a row without a usable symbol, so no symbol's coverage was updated" });
    return { written: events.length, rejected };
  });
}

/**
 * One window of past reports from the provider, checked. A bad row is left out
 * and counted. `through` is earlier than asked when the provider stopped early.
 */
export async function pastReports(provider: MarketDataProvider, symbols: string[], window: { from: string; through: string }) {
  if (!provider.getEarnings) throw new Error(`The ${provider.name} provider has no earnings calendar.`);
  const calendar = await provider.getEarnings(symbols, window);
  const through = etDateSchema.safeParse(calendar.through);
  if (calendar.from !== window.from || !through.success || through.data < window.from || through.data > window.through) {
    throw new Error("The earnings calendar came back for a different window than asked.");
  }
  const rejected: Rejection[] = [];
  const valid = new Map<string, EarningsEventInput>();
  for (const item of calendar.events) {
    const parsed = earningsEventSchema.safeParse(item);
    if (!parsed.success) rejected.push({ symbol: symbolOf(item), reason: describe(parsed.error.issues) });
    else if (!symbols.includes(parsed.data.symbol)) rejected.push({ symbol: parsed.data.symbol, reason: "symbol was not requested" });
    else if (parsed.data.reportDate < window.from || parsed.data.reportDate > through.data) {
      rejected.push({ symbol: parsed.data.symbol, reason: `report date ${parsed.data.reportDate} is outside the window asked for` });
    } else valid.set(`${parsed.data.symbol} ${parsed.data.reportDate}`, parsed.data);
  }
  return { events: [...valid.values()], rejected, through: through.data };
}

/**
 * Past reports for one window, with their results, for the Screener. It only
 * adds or updates reports: it never deletes one and never records coverage, so
 * the checklist's earnings-date rule can't be loosened by it. A bad row is
 * skipped and counted. `next` is where the provider stopped early, if it did.
 */
export async function ingestEarningsHistory(
  db: PrismaClient, options: IngestOptions & { symbols: string[]; window: { from: string; through: string } },
): Promise<IngestResult & { next: string | null }> {
  const now = options.now ?? new Date();
  const { provider, symbols, window } = options;
  let next: string | null = null;
  const result = await recorded(db, "earnings-history", provider, now, async () => {
    const { events: reports, rejected, through } = await pastReports(provider, symbols, window);
    const events = await withResults(db, reports, now);
    await db.$transaction(events.map(({ symbol, reportDate, ...data }) =>
      db.earningsEvent.upsert({ where: { symbol_reportDate: { symbol, reportDate } }, create: { symbol, reportDate, ...data }, update: data })));
    if (through < window.through) next = addDays(through, 1);
    return { written: events.length, rejected };
  });
  return { ...result, next };
}
