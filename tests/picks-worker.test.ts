// The worker fetches daily prices for picked stocks, and only that. Prices are made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { seedAgentDemo, DEMO_BENCHMARK } from "@/lib/demo/agent-seed";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { ingestDailyBars } from "@/lib/ingest/ingest";
import type { BarInput, DateRange } from "@/lib/ingest/types";
import { maybeSplit, pickSymbols, splitSuspects } from "@/lib/picks/prices";
import { loadPicks } from "@/lib/picks/score";
import { tick, type Attempt, type AttemptKey } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
const NOW = new Date("2027-01-06T22:00:00Z"); // Wed 5 PM ET, after the daily bars are due
const DAY = 86_400_000;
const ago = (days: number, from = NOW) => new Date(from.getTime() - days * DAY);

beforeEach(async () => {
  await db.suggestion.deleteMany(); await db.agentRun.deleteMany(); await db.ingestRun.deleteMany(); await db.myPick.deleteMany();
  await db.stockSplit.deleteMany(); await db.quote.deleteMany(); await db.bar.deleteMany(); await db.portfolioSnapshot.deleteMany(); await db.symbol.deleteMany();
  await db.symbol.createMany({ data: [{ symbol: "AAA" }, { symbol: "BBB" }] });
});
const add = (symbol: string, over: object = {}) => db.myPick.create({ data: { symbol, reason: "news", note: "n", bought: false, watched: ["AAA", "GONE"], createdAt: ago(1), openKey: symbol, ...over } });

/** Remembers what it was asked for, and can report a stock's prices on another scale, as after a split. */
class Watcher extends FakeProvider {
  bars: { symbols: string[]; range: DateRange }[] = [];
  quotes: string[][] = [];
  scale: (symbol: string) => number = () => 1;
  private quoting = false;
  constructor() { super({ seed: 5, now: () => NOW }); }
  async getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]> {
    if (!this.quoting) this.bars.push({ symbols: [...symbols].sort(), range }); // the fake makes its quotes from bars
    return (await super.getDailyBars(symbols, range)).map((b) => { const k = this.scale(b.symbol); return { ...b, open: b.open * k, high: b.high * k, low: b.low * k, close: b.close * k }; });
  }
  async getQuotes(symbols: string[]) {
    this.quotes.push([...symbols].sort());
    this.quoting = true;
    try { return await super.getQuotes(symbols); } finally { this.quoting = false; }
  }
}
const run = (p: Watcher, now = NOW) => tick(db, p, now, new Map<AttemptKey, Attempt>());

describe("daily prices for picks", () => {
  it("cover the pick and the stocks watched with it, in the same fetch", async () => {
    await add("NEWCO");
    const p = new Watcher();
    await run(p);
    expect(p.bars.map((b) => b.symbols)).toEqual([["AAA", "BBB", "GONE", "NEWCO", "SPY"]]);
    expect(p.quotes.flat()).not.toContain("NEWCO");
    expect(p.quotes.flat()).not.toContain("GONE");
  });
  it("don't put the stock on the watchlist", async () => {
    await add("NEWCO");
    await run(new Watcher());
    expect(await db.symbol.findUnique({ where: { symbol: "NEWCO" } })).toMatchObject({ onWatchlist: false });
    expect(await db.symbol.count({ where: { onWatchlist: true } })).toBe(2);
  });
  it("arrive on the next tick for a pick logged between fetches", async () => {
    const p = new Watcher();
    await run(p);
    await add("NEWCO");
    await tick(db, p, new Date(NOW.getTime() + 60_000), new Map());
    expect(p.bars.at(-1)!.symbols).toEqual(["GONE", "NEWCO"]);
  });
  it("cover a stock Dawn bought, on the watchlist or not, until it's sold", async () => {
    const order = await db.order.create({ data: { key: "b", symbol: "HELD", side: "buy", quantity: 1, limitCents: 2000, stopCents: 1900, targetCents: 2150, switchId: 0, status: "filled", startedAt: ago(3), cancelAfter: ago(3), finishedAt: ago(3), filledQty: 1, avgFillPrice: 20 } });
    const p = new Watcher();
    await run(p);
    expect(p.bars[0].symbols).toContain("HELD");
    expect(p.quotes.flat()).not.toContain("HELD");
    await db.order.delete({ where: { id: order.id } });
    await run(p, new Date(NOW.getTime() + DAY));
    expect(p.bars.at(-1)!.symbols).not.toContain("HELD");
  });
  it("change nothing when there are no picks", async () => {
    const p = new Watcher();
    await run(p);
    expect(p.bars.map((b) => b.symbols)).toEqual([["AAA", "BBB", "SPY"]]);
  });
  it("stop once a pick is finished, and come back for a late sale", async () => {
    await add("OLD", { createdAt: ago(111) });
    await add("YOUNG", { createdAt: ago(109) });
    await add("OOPS", { withdrawnAt: ago(1), openKey: null });
    expect((await pickSymbols(db, NOW)).sort()).toEqual(["AAA", "GONE", "YOUNG"]);
    await db.myPick.updateMany({ where: { symbol: "OLD" }, data: { soldAt: NOW } });
    expect(await pickSymbols(db, NOW)).toContain("OLD");
  });
});

describe("a possible split", () => {
  const bar = (close: number, fetched: number) => ({ ts: NOW, close, fetchedAt: new Date(fetched) });
  it.each([
    [100, 50, true], [100, 70, true], [100, 71, false], [70, 100, true], [71, 100, false], [100, 100, false], [10, 100, true],
  ])("from %d to %d: %s", (a, b, split) => {
    expect(maybeSplit(bar(a, 1), bar(b, 2))).toBe(split);
    expect(maybeSplit(bar(a, 1), bar(b, 1))).toBe(false); // fetched together, so it really moved
  });

  it("is settled by the daily fetch itself, which moves the whole history to the new scale", async () => {
    await add("NEWCO", { createdAt: ago(40) });
    const p = new Watcher();
    await run(p, ago(1));
    p.scale = (s) => (s === "NEWCO" ? 0.5 : 1);
    p.bars = [];
    await run(p);
    expect(p.bars).toHaveLength(1); // no second fetch
    expect(await db.stockSplit.findMany()).toMatchObject([{ symbol: "NEWCO", num: 2, den: 1, proof: "prices" }]);
    expect(await splitSuspects(db)).toEqual(new Map());
    const closes = await db.bar.findMany({ where: { symbol: "NEWCO", ts: { gte: ago(139) } }, orderBy: { ts: "asc" } });
    expect(closes.some((b, i) => i > 0 && b.close / closes[i - 1].close < 0.7)).toBe(false);
  });

  it("left in the stored prices makes the worker fetch the stock's whole history again", async () => {
    await add("NEWCO", { createdAt: ago(40) });
    const p = new Watcher();
    await run(p, ago(1));
    expect(await splitSuspects(db)).toEqual(new Map());
    // Older prices from before a 2-for-1 split, saved before Dawn looked for splits.
    await db.bar.updateMany({ where: { symbol: "NEWCO", ts: { lt: ago(15) } }, data: { open: { multiply: 2 }, high: { multiply: 2 }, low: { multiply: 2 }, close: { multiply: 2 } } });
    p.bars = [];
    await run(p);
    expect(p.bars).toHaveLength(2);
    expect(p.bars[1].symbols).toEqual(["NEWCO"]);
    expect(p.bars[1].range.from).toEqual(ago(140));
    expect(await splitSuspects(db)).toEqual(new Map());
    const closes = await db.bar.findMany({ where: { symbol: "NEWCO", ts: { gte: ago(139) } }, orderBy: { ts: "asc" } });
    expect(closes.some((b, i) => i > 0 && b.close / closes[i - 1].close < 0.7)).toBe(false);
    p.bars = [];
    await run(p, new Date(NOW.getTime() + DAY));
    expect(p.bars).toHaveLength(1);
  });

  it("isn't looked for after a failed fetch, or in a stock nobody picked", async () => {
    await db.bar.createMany({ data: [100, 50].map((c, i) => ({ symbol: "BBB", interval: "day", ts: ago(3 - i), open: c, high: c, low: c, close: c, volume: 1, fetchedAt: ago(i) })) });
    expect(await splitSuspects(db)).toEqual(new Map());
    await add("BBB");
    expect([...(await splitSuspects(db)).keys()]).toEqual(["BBB"]);
    // An older pick of the same stock needs its history on the new scale too.
    await add("BBB", { createdAt: ago(300), soldAt: ago(280), openKey: null });
    expect((await splitSuspects(db)).get("BBB")).toEqual(ago(400));
    const p = new Watcher();
    const asked: string[][] = [];
    p.getDailyBars = async (symbols) => { asked.push([...symbols].sort()); throw new Error("offline"); };
    await run(p);
    expect(asked[0]).toContain("BBB");
    expect(asked).not.toContainEqual(["BBB"]);
  });
});

it("the demo has a scored, a sold, a young and a withdrawn pick", async () => {
  await db.symbol.createMany({ data: ["CCC", "DDD", "EEE", "FFF"].map((symbol) => ({ symbol })) });
  const watched = (await db.symbol.findMany()).map((s) => s.symbol);
  await ingestDailyBars(db, { provider: new FakeProvider({ seed: 3 }), now: NOW, symbols: watched, range: { from: ago(200), to: NOW } });
  await seedAgentDemo(db, NOW);
  const { picks } = await loadPicks(db, NOW, DEMO_BENCHMARK);
  expect(picks).toHaveLength(5);
  expect(picks.filter((p) => p.month.similar !== null).length).toBeGreaterThanOrEqual(3);
  expect(picks.filter((p) => p.held !== null)).toHaveLength(1);
  expect(picks.filter((p) => p.withdrawnAt)).toHaveLength(1);
  expect(picks.filter((p) => !p.withdrawnAt && p.month.spy === null)).toHaveLength(1);
});
