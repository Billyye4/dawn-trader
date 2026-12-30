import type { PrismaClient } from "@/generated/prisma/client";

// A made-up account and suggestions for the approval tests: a $1,000 account
// with $500 buying power, and a $20 stock that sizes to 4 shares at $20.01.

export const NOW = new Date("2027-01-05T17:30:00Z"); // Tue 12:30 PM ET
export const PIN = "482916";
export const CEILINGS = { maxOrderCents: 10_000, maxDailyOrderCents: 30_000 };
export const ORDER = { quantity: 4, limitCents: 2001 };
const ago = (minutes: number, from = NOW) => new Date(from.getTime() - minutes * 60_000);

let n = 0;

export async function reset(db: PrismaClient) {
  await db.orderEvent.deleteMany(); await db.exitCheck.deleteMany(); await db.order.deleteMany({ where: { side: "sell" } }); await db.order.deleteMany(); await db.practiceAnswer.deleteMany(); await db.approval.deleteMany(); await db.riskEvent.deleteMany(); await db.alert.deleteMany();
  await db.alertPreference.deleteMany(); await db.agentRun.deleteMany(); await db.screenRun.deleteMany(); await db.killSwitchChange.deleteMany();
  await db.stockSplit.deleteMany(); await db.quote.deleteMany(); await db.bar.deleteMany(); await db.portfolioSnapshot.deleteMany(); await db.brokerOrder.deleteMany();
  await db.earningsCoverage.deleteMany(); await db.earningsEvent.deleteMany(); await db.riskLimitChange.deleteMany(); await db.stockThemeChange.deleteMany();
  await db.cashReserve.deleteMany(); await db.pinCredential.deleteMany(); await db.securityEvent.deleteMany(); await db.symbol.deleteMany();
}

/** The 10 weekdays before NOW: a made-up stock that closed at $20 each day. */
export const HISTORY = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-03", "2027-01-04"].map((d) => ({ ts: new Date(d), close: 20 }));

/** Stores that history, once. */
export async function addHistory(db: PrismaClient, symbol: string, closes = HISTORY) {
  if ((await db.bar.count({ where: { symbol } })) > 0) return;
  await db.symbol.upsert({ where: { symbol }, create: { symbol, onWatchlist: false }, update: {} });
  await db.bar.createMany({ data: closes.map(({ ts, close }) => ({ symbol, interval: "day", ts, open: close, high: close, low: close, close, volume: 1000, fetchedAt: NOW })) });
}

/** Puts a stock in a theme, in effect from `at`. */
export const setTheme = (db: PrismaClient, symbol: string, newTheme: string, at = NOW) =>
  db.stockThemeChange.create({ data: { symbol, newTheme, requestedAt: at, effectiveAt: at } });

export async function addStock(db: PrismaClient, symbol: string, quoteAt = ago(1)) {
  await db.symbol.create({ data: { symbol, onWatchlist: true } });
  await setTheme(db, symbol, "other", new Date(0));
  await db.quote.create({ data: { symbol, ts: quoteAt, last: 20, bid: 19.99, ask: 20.01, fetchedAt: quoteAt } });
  await db.earningsCoverage.create({ data: { symbol, fromDate: "2026-12-29", throughDate: "2027-01-28", fetchedAt: new Date("2027-01-05T12:31:00Z") } });
  await addHistory(db, symbol);
}

export const addAccount = (db: PrismaClient, over: { ts?: Date; accountValue?: number; buyingPower?: number } = {}) =>
  db.portfolioSnapshot.create({ data: { ts: ago(5), accountValue: 1000, cash: 500, buyingPower: 500, ...over } });

export interface PickOptions {
  symbol?: string; createdAt?: Date; policy?: string; source?: string; eligible?: boolean; stop?: number; target?: number; scheduled?: boolean; benchmark?: string | null;
}

/** One suggestion with its own run and screen. Returns the suggestion. */
export async function addPick(db: PrismaClient, o: PickOptions = {}) {
  const { symbol = "TEST", createdAt = ago(2), policy = "gated", source = "agent", eligible = true, stop = 18.01, target = 23.01, scheduled = false, benchmark = "BENCH" } = o;
  const screen = await db.screenRun.create({ data: {
    ts: createdAt, asOf: createdAt, kind: "live", ruleSetVersion: "t", validationVersion: "t", config: {}, cacheKey: `t-${++n}`, watchlistKey: "t",
    results: { create: { symbol, score: 1, indicators: {}, rules: [], passed: true, eligible } },
  } });
  const run = await db.agentRun.create({ data: {
    status: "ok", startedAt: createdAt, finishedAt: createdAt, promptVersion: "t", ownerPid: 0, seed: 1, candidatePolicy: policy, screenRunId: screen.id,
    benchmark, benchmarkPrice: 100, scheduleKey: scheduled ? `slot-${n}` : null,
    suggestions: { create: { source, pairIndex: 0, symbol, thesis: "Made up", risks: [], createdAt, sessionDate: "2027-01-05", priceAtSuggestion: 20, priceObservedAt: createdAt, stop, target } },
  }, include: { suggestions: true } });
  return run.suggestions[0];
}

/** Runs `before` once, right as the transaction that saves an approval starts. */
export function racing(db: PrismaClient, before: () => Promise<unknown>): PrismaClient {
  let done = false;
  return new Proxy(db, {
    get(target, key) {
      if (key !== "$transaction" || done) return Reflect.get(target, key);
      return async (work: never) => { done = true; await before(); return target.$transaction(work); };
    },
  });
}
