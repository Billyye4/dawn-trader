import type { PrismaClient } from "@/generated/prisma/client";
import {
  barSchema,
  portfolioSchema,
  quoteSchema,
  type DateRange,
  type MarketDataProvider,
} from "./types";

// Ingest pulls from a provider and writes to SQLite. No model is involved.
// Every row is validated before it is written; a bad row is skipped and counted,
// never "fixed". Writes are upserts on the natural key, so a rerun is harmless.

export type IngestKind = "bars" | "quotes" | "portfolio";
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
async function recorded(
  db: PrismaClient,
  kind: IngestKind,
  provider: MarketDataProvider,
  now: Date,
  work: () => Promise<{ written: number; rejected: Rejection[] }>,
): Promise<IngestResult> {
  const run = await db.ingestRun.create({
    data: { kind, provider: provider.name, startedAt: now, status: "running" },
  });
  provider.drainCost?.(); // start this run's cost from zero
  const cost = () => (provider.drainCost ? provider.drainCost() : null);
  try {
    const { written, rejected } = await work();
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
        detail: summarize(rejected),
      },
    });
    return { runId: run.id, kind, status, written, rejected, costUsd };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const costUsd = cost();
    await db.ingestRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), status: "failed", costUsd, detail: error.slice(0, 500) },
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
  options: IngestOptions & { range: DateRange },
): Promise<IngestResult> {
  const now = options.now ?? new Date();
  const { provider, range } = options;
  return recorded(db, "bars", provider, now, async () => {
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

    const fetchedAt = now;
    for (let i = 0; i < valid.length; i += BATCH) {
      await db.$transaction(
        valid.slice(i, i + BATCH).map((b) => {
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
    return { written: valid.length, rejected };
  });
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
        positions: { create: p.positions },
      },
    });
    return { written: 1, rejected: [] };
  });
}
