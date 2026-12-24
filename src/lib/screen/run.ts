import { createHash } from "node:crypto";
import type { PrismaClient, Prisma, ScreenRun } from "@/generated/prisma/client";
import { backtest, VALIDATION } from "@/lib/backtest/engine";
import { validateBars } from "@/lib/indicators";
import { etParts } from "@/lib/worker/schedule";
import { RULE_SET_VERSION, screen } from "./rules";

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const watchlistKey = (symbols: string[]) => digest([...symbols].sort());

/** The live selection can point back to an older cached research snapshot. */
export async function currentScreenRun(db: PrismaClient) {
  const state = await db.screenState.findUnique({ where: { kind: "live" }, include: { run: true } });
  return state?.run ?? db.screenRun.findFirst({ where: { kind: "live" }, orderBy: { id: "desc" } });
}

async function activateRun(db: PrismaClient, run: ScreenRun) {
  if (run.kind === "live") {
    await db.screenState.upsert({
      where: { kind: "live" },
      create: { kind: "live", runId: run.id },
      update: { runId: run.id },
    });
  }
  return run;
}

/** Persist one immutable snapshot, with all outcomes bounded by the ET observation date. */
export async function runScreen(
  db: PrismaClient,
  { asOf, kind = "live" }: { asOf: Date; kind?: "live" | "replay" },
) {
  if (!Number.isFinite(asOf.getTime())) throw new Error("Invalid observation date.");
  const day = etParts(asOf).date;
  const boundary = new Date(day + "T00:00:00.000Z");
  const symbols = await db.symbol.findMany({ where: { onWatchlist: true }, orderBy: { symbol: "asc" } });
  const bars = await db.bar.findMany({
    where: { interval: "day", symbol: { in: symbols.map(s => s.symbol) }, ts: { lt: boundary } },
    orderBy: [{ symbol: "asc" }, { ts: "asc" }],
  });
  const config = { ...VALIDATION, maxBarAgeDays: 7 };
  const key = watchlistKey(symbols.map(s => s.symbol));
  const cacheKey = digest({ day, kind, version: RULE_SET_VERSION, config, key,
    bars: bars.map(({ symbol, ts, open, high, low, close, volume }) => ({ symbol, ts, open, high, low, close, volume })) });
  const previous = await db.screenRun.findUnique({ where: { cacheKey } });
  if (previous) return activateRun(db, previous);
  const source = await db.ingestRun.findFirst({
    where: { kind: "bars", status: { in: ["ok", "partial"] } }, orderBy: { id: "desc" },
  });
  const results = symbols.map(({ symbol }) => {
    const history = bars.filter(b => b.symbol === symbol);
    const last = history.at(-1);
    try {
      validateBars(history);
    } catch {
      // One bad history blocks only its own symbol, so the rest of the screen still runs.
      const empty = { sma50: null, rsi14: null, atr14: null, averageVolume20: null };
      return { symbol, barAt: last?.ts ?? null, score: 0, indicators: empty, rules: json([]),
        passed: false, failedRule: "invalid-bars", stop: null, target: null,
        eligible: false, gateFailure: "invalid-bars", backtests: { create: [] } };
    }
    const current = screen(history);
    if (last && boundary.getTime() - last.ts.getTime() > config.maxBarAgeDays * 86_400_000) {
      current.passed = false; current.failedRule = "stale-bars";
    }
    const periods = [backtest(history, "in-sample"), backtest(history, "holdout")];
    const failed = periods.find(p => !p.passed);
    return {
      symbol, barAt: last?.ts ?? null, score: current.score,
      indicators: current.indicators, rules: json(current.rules),
      passed: current.passed, failedRule: current.failedRule, stop: current.stop, target: current.target,
      eligible: current.passed && !failed,
      gateFailure: failed ? failed.period + ":" + failed.failedRule : null,
      backtests: { create: periods.map(({ trades, ...p }) => ({ ...p, trades: json(trades) })) },
    };
  });
  let run: ScreenRun;
  try {
    run = await db.screenRun.create({ data: {
      ts: new Date(), asOf, kind, ruleSetVersion: RULE_SET_VERSION,
      validationVersion: VALIDATION.version, config, cacheKey,
      sourceIngestId: source?.id, watchlistKey: key,
      results: { create: results },
    } });
  } catch (error) {
    // The worker and a manual run may race; unique fingerprint makes this idempotent.
    const raced = await db.screenRun.findUnique({ where: { cacheKey } });
    if (!raced) throw error;
    run = raced;
  }
  return activateRun(db, run);
}

/** Daily recomputation plus refresh after bar ingest or watchlist changes. */
export async function screenTick(db: PrismaClient, now: Date) {
  const source = await db.ingestRun.findFirst({
    where: { kind: "bars", status: { in: ["ok", "partial"] } }, orderBy: { id: "desc" },
  });
  if (!source) return null;
  const latest = await currentScreenRun(db);
  const symbols = await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } });
  // A split found by the order process rescales a stock's bars without a new ingest run.
  const split = latest && await db.stockSplit.findFirst({ where: { symbol: { in: symbols.map(s => s.symbol) }, foundAt: { gt: latest.ts } }, select: { id: true } });
  if (latest && !split && latest.sourceIngestId === source.id && latest.watchlistKey === watchlistKey(symbols.map(s => s.symbol)) &&
      latest.ruleSetVersion === RULE_SET_VERSION && latest.validationVersion === VALIDATION.version &&
      etParts(latest.asOf).date === etParts(now).date) return null;
  const run = await runScreen(db, { asOf: now });
  // If the data was identical, advance the source marker without changing its research snapshot.
  if (run.sourceIngestId !== source.id) {
    await db.screenRun.update({ where: { id: run.id }, data: { sourceIngestId: source.id } });
  }
  return run;
}
