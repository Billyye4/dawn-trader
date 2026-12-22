import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarketDataProvider, PortfolioInput, QuoteInput } from "@/lib/ingest/types";
import { NOT_CONNECTED, refreshNow, refreshSymbols, tick } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

// `npm run refresh`: quotes and the portfolio once, now, whatever the schedule
// says, sharing one CLI run, with the unknown-order check. All data is made up.

const { db, close } = testDb();
afterAll(close);

const FRIDAY_NOON = new Date("2026-12-18T17:00:00Z"); // regular hours
const SATURDAY = new Date("2026-12-19T15:00:00Z"); // outside the refresh window

const quote = (symbol: string, ts: Date): QuoteInput => ({ symbol, ts, last: 100, bid: 99.9, ask: 100.1, previousClose: 99 });

function portfolio(ts: Date, over: Partial<PortfolioInput> = {}): PortfolioInput {
  return { ts, accountValue: 1000, cash: 500, buyingPower: 500, positions: [], orders: [], tradeApprovals: true, ...over };
}

/** A provider that records what it was asked, in order. */
function recording(now: Date, over: Partial<PortfolioInput> = {}, fail?: string) {
  const log: string[] = [];
  const provider: MarketDataProvider = {
    name: "stub",
    getDailyBars: async () => [],
    combineNextQuotesWithPortfolio: () => void log.push("combine"),
    getQuotes: async (symbols) => {
      log.push(`quotes:${symbols.join(",")}`);
      if (fail) throw new Error(fail);
      return symbols.map((s) => quote(s, now));
    },
    getPortfolio: async () => {
      log.push("portfolio");
      if (fail) throw new Error(fail);
      return portfolio(now, over);
    },
  };
  return { provider, log };
}

beforeEach(async () => {
  await db.brokerOrder.deleteMany();
  await db.quote.deleteMany();
  await db.portfolioSnapshot.deleteMany();
  await db.ingestRun.deleteMany();
  await db.symbol.deleteMany();
  await db.symbol.createMany({ data: [{ symbol: "AAA", onWatchlist: true }, { symbol: "OFF", onWatchlist: false }] });
});

describe("refreshSymbols", () => {
  it("is the watchlist plus SPY", async () => {
    expect(await refreshSymbols(db)).toEqual(["AAA", "SPY"]);
  });

  it("doesn't list SPY twice when it's on the watchlist", async () => {
    await db.symbol.create({ data: { symbol: "SPY", onWatchlist: true } });
    expect((await refreshSymbols(db)).filter((s) => s === "SPY")).toHaveLength(1);
  });
});

describe("refreshNow", () => {
  it("refreshes quotes and the portfolio in one combined run", async () => {
    const { provider, log } = recording(FRIDAY_NOON);
    const results = await refreshNow(db, provider, FRIDAY_NOON);
    expect(results.map((r) => [r.kind, r.status])).toEqual([
      ["quotes", "ok"],
      ["portfolio", "ok"],
    ]);
    expect(log).toEqual(["combine", "quotes:AAA,SPY", "portfolio"]);
    expect(await db.portfolioSnapshot.count()).toBe(1);
  });

  it("runs outside the refresh window, where the worker's tick does nothing", async () => {
    // Give tick nothing else to do, so only the schedule decides: every job
    // last ran after Saturday's 8 AM ET bar run.
    await db.ingestRun.createMany({
      data: ["bars", "quotes", "portfolio"].map((kind) => ({ kind, provider: "stub", startedAt: new Date("2026-12-19T14:00:00Z"), status: "ok" })),
    });
    const { provider: idle } = recording(SATURDAY);
    // (It may still fill in price history for a new symbol, which isn't a refresh.)
    const ticked = (await tick(db, idle, SATURDAY, new Map())).map((r) => r.kind);
    expect(ticked).not.toContain("quotes");
    expect(ticked).not.toContain("portfolio");

    const { provider } = recording(SATURDAY);
    const results = await refreshNow(db, provider, SATURDAY);
    expect(results.map((r) => r.status)).toEqual(["ok", "ok"]);
  });

  it("runs the unknown-order check and stores the approvals setting", async () => {
    const order = { brokerId: "ord-1", symbol: "AAA", side: "buy" as const, quantity: 1, state: "filled", createdAt: FRIDAY_NOON, placedAgent: "user", agentInitiated: false };
    const { provider } = recording(FRIDAY_NOON, { orders: [order], tradeApprovals: false });
    const [, p] = await refreshNow(db, provider, FRIDAY_NOON);
    expect(p.alert).toBe("1 new order Dawn didn't place; see Today. Kill switch turned on");
    expect(await db.brokerOrder.count()).toBe(1);
    expect((await db.portfolioSnapshot.findFirstOrThrow()).tradeApprovals).toBe(false);

    // Running it again doesn't raise the same order twice.
    const again = recording(new Date(FRIDAY_NOON.getTime() + 60_000), { orders: [order] });
    const [, p2] = await refreshNow(db, again.provider, new Date(FRIDAY_NOON.getTime() + 60_000));
    expect(p2.alert).toBeUndefined();
  });

  it("skips the portfolio when Robinhood isn't connected", async () => {
    const { provider, log } = recording(FRIDAY_NOON, {}, `${NOT_CONNECTED}, so the server is most likely not connected.`);
    const results = await refreshNow(db, provider, FRIDAY_NOON);
    expect(results.map((r) => [r.kind, r.status])).toEqual([["quotes", "failed"]]);
    expect(log).not.toContain("portfolio");
    expect(await db.portfolioSnapshot.count()).toBe(0);
  });

  it("still tries the portfolio after another kind of failure, and records both", async () => {
    const { provider, log } = recording(FRIDAY_NOON, {}, "down");
    const results = await refreshNow(db, provider, FRIDAY_NOON);
    expect(results.map((r) => [r.kind, r.status, r.error])).toEqual([
      ["quotes", "failed", "down"],
      ["portfolio", "failed", "down"],
    ]);
    expect(log).toContain("portfolio");
    expect(await db.ingestRun.count({ where: { status: "failed" } })).toBe(2);
  });

  it("works with a provider that can't combine runs", async () => {
    const { provider } = recording(FRIDAY_NOON);
    delete provider.combineNextQuotesWithPortfolio;
    expect((await refreshNow(db, provider, FRIDAY_NOON)).map((r) => r.status)).toEqual(["ok", "ok"]);
  });
});

describe("makeProvider", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(vars: Record<string, string>) {
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
    vi.resetModules();
    return (await import("@/lib/ingest/make-provider")).makeProvider;
  }

  it("uses Robinhood by default", async () => {
    const makeProvider = await load({ DATABASE_URL: "file:./dawn.db", DAWN_PROVIDER: "robinhood" });
    expect(makeProvider().name).toBe("robinhood");
  });

  it("allows generated prices only with a demo database", async () => {
    const demo = await load({ DATABASE_URL: "file:./data/demo.db", DAWN_PROVIDER: "fake" });
    expect(demo().name).toBe("fake");
    const real = await load({ DATABASE_URL: "file:C:/Users/Someone/Dawn/dawn.db", DAWN_PROVIDER: "fake" });
    expect(() => real()).toThrow(/only allowed with a demo database/);
  });
});
