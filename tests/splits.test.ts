// Stock splits: telling one from a crash, saving it once, and keeping stored
// prices, screens and scores on one scale.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { scoreSuggestions } from "@/lib/agent/scoring";
import { ingestDailyBars } from "@/lib/ingest/ingest";
import type { BarInput, MarketDataProvider } from "@/lib/ingest/types";
import { combine, comparePast, compareShares, inverse, NO_SPLIT, priceAfter, ratioText, sharesAfter, type Ratio } from "@/lib/splits/ratio";
import { CATCH_UP_DAYS, loadSplits, lookForSplit, ratioSince, readPast, saveSplit, splitAfter, storedCloses, type AccountReading } from "@/lib/splits/store";
import { runScreen, screenTick } from "@/lib/screen/run";
import { walk } from "./helpers/bars";
import { bought } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addHistory, addPick, HISTORY, NOW, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await db.ingestRun.deleteMany(); await db.symbol.create({ data: { symbol: "TEST" } }); });

const cents = (n: number) => Math.round(n * 100) / 100;
const r = (num: number, den: number): Ratio => ({ num, den });
const TWO = r(2, 1);
const PRICES = [20.13, 19.87, 20.55, 21.02, 20.4, 19.99, 20.31, 20.74, 21.3, 20.9];
/** The same days before and after a split, each rounded to a cent as a broker does. */
const pairs = (by: Ratio, prices = PRICES) => prices.map((p) => ({ before: cents(p), after: cents((p * by.den) / by.num) }));

describe("what past prices prove", () => {
  it.each([[2, 1], [3, 1], [3, 2], [5, 4], [4, 3], [21, 20], [51, 50], [10, 1], [20, 1], [50, 1], [1, 2], [1, 3], [1, 8], [1, 10], [1, 25], [1, 100]])("a %d-for-%d split", (num, den) => {
    expect(comparePast(pairs(r(num, den)))).toEqual({ kind: "split", ratio: r(num, den) });
  });
  it("a split of a cheap stock, where a cent is a lot", () => {
    const cheap = [1.23, 1.19, 1.3, 1.27, 1.21, 1.25];
    expect(comparePast(pairs(TWO, cheap))).toEqual({ kind: "split", ratio: TWO });
    expect(comparePast(pairs(r(1, 20), cheap))).toEqual({ kind: "split", ratio: r(1, 20) });
  });
  it.each([
    ["nothing changed", pairs(NO_SPLIT), "same"],
    ["one price was corrected", pairs(NO_SPLIT).map((p, i) => (i === 3 ? { ...p, after: p.after * 0.5 } : p)), "same"],
    ["half of them were corrected", pairs(NO_SPLIT).map((p, i) => (i % 2 ? { ...p, after: p.after * 0.5 } : p)), "same"],
    ["seven of ten moved", pairs(TWO).map((p, i) => (i < 3 ? { ...p, after: p.before } : p)), "odd"],
    ["all moved, by an amount no split makes", PRICES.map((p) => ({ before: p, after: cents(p / 1.253) })), "odd"],
    ["all moved, each differently", PRICES.map((p, i) => ({ before: p, after: cents(p / (2 + i / 10)) })), "odd"],
    ["a split, with two prices corrected as well", pairs(TWO).map((p, i) => (i < 2 ? { ...p, after: p.after * 1.03 } : p)), "split"],
    ["a split, with three prices corrected", pairs(TWO).map((p, i) => (i < 3 ? { ...p, after: p.after * 1.03 } : p)), "odd"],
    ["five days, one of them corrected", pairs(TWO).slice(0, 5).map((p, i) => (i < 1 ? { ...p, after: p.after * 1.03 } : p)), "odd"],
    ["four days", pairs(TWO).slice(0, 4), "unknown"],
    ["no days", [], "unknown"],
    ["prices that aren't prices", pairs(TWO).map((p) => ({ ...p, after: NaN })), "unknown"],
    ["zeros", pairs(TWO).map((p) => ({ ...p, before: 0 })), "unknown"],
  ] as const)("%s", (_, given, kind) => { expect(comparePast(given).kind).toBe(kind); });
  it("five days are enough", () => { expect(comparePast(pairs(TWO).slice(0, 5)).kind).toBe("split"); });

  it("any real split, at any price of $1 or more, is read exactly", () => {
    fc.assert(fc.property(fc.array(fc.double({ min: 1, max: 900, noNaN: true }), { minLength: 5, maxLength: 12 }), fc.constantFrom(r(2, 1), r(3, 1), r(4, 1), r(3, 2), r(5, 4), r(1, 5), r(1, 10), r(1, 30)), (prices, by) => {
      const given = pairs(by, prices);
      fc.pre(given.every((p) => p.after >= 0.5));
      expect(comparePast(given)).toEqual({ kind: "split", ratio: by });
    }), { numRuns: 500, seed: 1 });
  });
  it("prices that have nothing to do with each other are never a split", () => {
    const price = fc.double({ min: 5, max: 500, noNaN: true });
    fc.assert(fc.property(fc.array(fc.record({ before: price, after: price }), { minLength: 5, maxLength: 12 }), (given) => {
      const factors = given.map((p) => p.before / p.after);
      fc.pre(Math.max(...factors) / Math.min(...factors) > 1.05);
      expect(comparePast(given).kind).not.toBe("split");
    }), { numRuns: 1000, seed: 2 });
  });
});

describe("what a share count proves", () => {
  it.each([
    ["2-for-1", 2, 4, 20, 10, TWO], ["2-for-1, and the price fell on top", 2, 4, 20, 7, TWO], ["2-for-1, and it rose", 2, 4, 20, 13, TWO],
    ["3-for-2", 4, 6, 20, 13.3, r(3, 2)], ["3-for-2 of one share", 1, 1.5, 20, 13.3, r(3, 2)], ["1-for-10", 10, 1, 2, 20.5, r(1, 10)], ["1-for-10 of 15 shares", 15, 1.5, 2, 20, r(1, 10)],
    ["twice the shares, and the price didn't move", 2, 4, 20, 20, null], ["twice the shares, and the price collapsed", 2, 4, 20, 2, null],
    ["half the shares, and the price didn't move", 4, 2, 20, 20, null],
    // Cash for part of a share: the count alone would name the wrong split.
    ["3 shares after a 3-for-2, with cash for the half", 3, 4, 20, 13.33, null], ["11 shares after a 1-for-10, with cash for the tenth", 11, 1, 2, 20, null], ["5 shares after a 1-for-4, with cash", 5, 1, 2, 8, null], ["12 after a 1-for-10", 12, 1, 2, 20, null],
    ["the same count", 4, 4, 20, 10, null], ["nothing before", 0, 4, 20, 10, null], ["nothing after", 4, 0, 20, 10, null], ["no price", 2, 4, NaN, 10, null],
  ] as const)("%s", (_, had, has, before, last, want) => { expect(compareShares(had, has, before, last)).toEqual(want); });
});

describe("the arithmetic", () => {
  it("moves prices and shares opposite ways, so the money stays the same", () => {
    expect([priceAfter(1900, TWO), sharesAfter(4, TWO)]).toEqual([950, 8]);
    expect([priceAfter(1900, r(1, 10)), sharesAfter(4, r(1, 10))]).toEqual([19000, 0.4]);
    expect(priceAfter(1900, r(3, 1))).toBe(633);
    expect(priceAfter(1, r(50, 1))).toBe(1); // never free
  });
  it("combines splits, and one back undoes one forward", () => {
    expect(combine(TWO, r(3, 2))).toEqual(r(3, 1));
    expect(combine(r(3, 2), inverse(r(3, 2)))).toEqual(NO_SPLIT);
    expect([ratioText(TWO), ratioText(r(1, 10))]).toEqual(["2-for-1", "1-for-10"]);
  });
});

const later = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;

describe("saving a split", () => {
  it("moves every stored bar and leaves the volume in dollars alone, once", async () => {
    await addHistory(db, "TEST"); await addHistory(db, "OTHER");
    const stored = await storedCloses(db, "TEST");
    expect(await saveSplit(db, "TEST", TWO, "prices", stored, NOW)).toBe(true);
    const bars = await db.bar.findMany({ where: { symbol: "TEST" } });
    expect(bars).toHaveLength(10);
    for (const b of bars) expect(b).toMatchObject({ open: 10, high: 10, low: 10, close: 10, volume: 2000 });
    expect(await db.bar.findFirst({ where: { symbol: "OTHER" } })).toMatchObject({ close: 20, volume: 1000 });
    // The other process proved the same split from the prices as they were.
    expect(await saveSplit(db, "TEST", TWO, "prices", stored, later(1000))).toBe(false);
    expect(await loadSplits(db, ["TEST"])).toMatchObject([{ num: 2, den: 1, foundAt: NOW, proof: "prices" }]);
    expect((await storedCloses(db, "TEST")).every((b) => b.close === 10)).toBe(true);
  });
  it("clears that stock's 15-minute candles, which are fetched again on the new scale, but only if the split is saved", async () => {
    await addHistory(db, "TEST"); await addHistory(db, "OTHER");
    for (const symbol of ["TEST", "OTHER"]) await db.intradayBar.create({ data: { symbol, ts: NOW, open: 20, high: 20, low: 20, close: 20, volume: 1, fetchedAt: NOW } });
    const stored = await storedCloses(db, "TEST");
    expect(await saveSplit(db, "TEST", TWO, "prices", stored.map((b) => ({ ...b, close: 21 })), NOW)).toBe(false);
    expect(await db.intradayBar.count()).toBe(2);
    // The database gives out right after the candles are cleared: everything is put back.
    const failing = new Proxy(db, { get: (t, k) => k !== "$transaction" ? Reflect.get(t, k) : (work: (tx: unknown) => Promise<unknown>) => t.$transaction((tx) =>
      work(new Proxy(tx, { get: (x, p) => (p === "exitCheck" ? { updateMany: () => Promise.reject(new Error("disk full")) } : Reflect.get(x, p)) }))) });
    await expect(saveSplit(failing, "TEST", TWO, "prices", stored, NOW)).rejects.toThrow("disk full");
    expect([await db.intradayBar.count(), await db.stockSplit.count()]).toEqual([2, 0]);
    expect(await saveSplit(db, "TEST", TWO, "prices", stored, NOW)).toBe(true);
    expect((await db.intradayBar.findMany()).map((c) => c.symbol)).toEqual(["OTHER"]);
    await db.intradayBar.deleteMany();
  });
  it("two processes at once save it once", async () => {
    await addHistory(db, "TEST");
    const stored = await storedCloses(db, "TEST");
    const results = await Promise.all([1, 2, 3].map(() => saveSplit(db, "TEST", TWO, "prices", stored, NOW)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.stockSplit.count()).toBe(1);
    expect((await storedCloses(db, "TEST")).every((b) => b.close === 10)).toBe(true);
  });
  it("waits for an unfinished order in that stock only, and needs a price to go by", async () => {
    await addHistory(db, "TEST"); await addHistory(db, "OTHER");
    const { id } = await bought(db, { status: "open", filledQty: 0, finishedAt: null });
    const stored = await storedCloses(db, "TEST");
    expect(await saveSplit(db, "TEST", TWO, "prices", stored, NOW)).toBe(false);
    expect(await db.stockSplit.count()).toBe(0);
    expect((await storedCloses(db, "TEST"))[0].close).toBe(20);
    expect(await saveSplit(db, "OTHER", TWO, "prices", await storedCloses(db, "OTHER"), NOW)).toBe(true);
    await db.order.update({ where: { id }, data: { status: "cancelled", finishedAt: NOW } });
    expect(await saveSplit(db, "TEST", TWO, "prices", stored, NOW)).toBe(true);
    expect(await saveSplit(db, "NOBARS", TWO, "shares", [], NOW)).toBe(false);
  });
  it("reads a number by the splits found after it was written, for its own stock", async () => {
    for (const [symbol, num, den, day] of [["TEST", 2, 1, 1], ["TEST", 1, 10, 3], ["OTHER", 5, 1, 2]] as const) await db.stockSplit.create({ data: { symbol, num, den, foundAt: later(day * DAY), proof: "prices" } });
    const splits = await loadSplits(db, ["TEST", "OTHER"]);
    expect(ratioSince(splits, "TEST", NOW)).toEqual(r(1, 5));
    expect(ratioSince(splits, "TEST", NOW, later(2 * DAY))).toEqual(TWO);
    expect(ratioSince(splits, "TEST", later(DAY))).toEqual(r(1, 10));
    expect(ratioSince(splits, "TEST", later(3 * DAY))).toEqual(NO_SPLIT);
    expect([await splitAfter(db, "TEST", NOW), await splitAfter(db, "TEST", later(3 * DAY)), await splitAfter(db, "TEST", later(3 * DAY + 1)), await splitAfter(db, "NONE", NOW)]).toEqual([true, true, false, false]);
  });
});

describe("past prices that lag behind a split the share count proved", () => {
  const old = HISTORY;
  beforeEach(async () => {
    await addHistory(db, "TEST");
    await saveSplit(db, "TEST", TWO, "shares", await storedCloses(db, "TEST"), NOW);
  });
  const read = async (fetched: typeof HISTORY, at: Date) => (await readPast(db, "TEST", await storedCloses(db, "TEST"), fetched, at)).kind;
  it("aren't a split back, for a week", async () => {
    expect(await read(old, later(DAY))).toBe("behind");
    expect(await read(old, later(CATCH_UP_DAYS * DAY - 1))).toBe("behind");
    expect(await read(old.map((b) => ({ ...b, close: 10 })), later(DAY))).toBe("same"); // caught up
    // After that the prices win: the share count must have been wrong.
    expect(await read(old, later(CATCH_UP_DAYS * DAY))).toBe("split");
  });
  it("another split in that week is still seen", async () => {
    expect(await read(old.map((b) => ({ ...b, close: 5 })), later(DAY))).toBe("split");
  });
  it("one that prices proved can be taken back at once", async () => {
    await db.stockSplit.updateMany({ data: { proof: "prices" } });
    expect(await read(old, later(DAY))).toBe("split");
  });
});

describe("looking for a split in a broker reading", () => {
  const YESTERDAY = new Date("2027-01-04T20:00:00Z");
  const reading = (over: Partial<AccountReading> & { held?: number } = {}): AccountReading => ({
    last: 20, closes: HISTORY, positions: [{ symbol: "TEST", quantity: over.held ?? 4 }], orders: [], ...over,
  });
  const account = (quantity: number, ts = YESTERDAY, symbol = "TEST") =>
    db.portfolioSnapshot.create({ data: { ts, accountValue: 1000, cash: 500, buyingPower: 500, positions: { create: { symbol, quantity, marketValue: 80 } } } });
  const look = async (over: Partial<AccountReading> & { held?: number } = {}) => {
    const sign = await lookForSplit(db, "TEST", reading(over), NOW);
    return sign.kind === "split" ? `${sign.proof} ${ratioText(sign.ratio)}` : sign.kind;
  };
  const traded = (side: string, filledQuantity: number, createdAt = new Date("2027-01-05T15:00:00Z"), symbol = "TEST") => ({ symbol, side, filledQuantity, createdAt });
  const halved = HISTORY.map((b) => ({ ...b, close: 10 }));
  beforeEach(async () => { await addHistory(db, "TEST"); await account(4); });

  it.each([
    ["an ordinary day", {}, "none"], ["a crash", { last: 10 }, "none"], ["a crash to almost nothing", { last: 0.5 }, "none"], ["a big rise", { last: 30 }, "none"],
    ["past prices changed", { last: 10, closes: halved }, "prices 2-for-1"], ["past prices changed, and the shares are late", { last: 10, closes: halved, held: 4 }, "prices 2-for-1"],
    ["past prices changed, and both say so", { last: 10, closes: halved, held: 8 }, "prices 2-for-1"],
    ["only the share count changed", { last: 10, held: 8 }, "shares 2-for-1"], ["a reverse split by share count", { last: 81, held: 1 }, "shares 1-for-4"],
    ["a share count that fits no price", { last: 20, held: 8 }, "unclear"], ["a share count that fits no split", { last: 10, held: 7 }, "unclear"], ["the shares are gone", { last: 20, held: 0 }, "unclear"],
    ["a jump with nothing to explain it", { last: 30.01 }, "unclear"], ["a tenfold jump", { last: 200 }, "unclear"],
    ["too little history", { closes: HISTORY.slice(0, 4) }, "unclear"], ["no history", { closes: [] }, "unclear"],
    ["history that fits no split", { closes: HISTORY.map((b) => ({ ...b, close: 16 })) }, "prices 5-for-4"], ["odd history", { closes: HISTORY.map((b) => ({ ...b, close: 15.96 })) }, "unclear"],
    ["only the share count, with no history", { last: 10, held: 8, closes: [] }, "shares 2-for-1"],
    ["you bought more by hand, and it crashed", { last: 10, held: 8, orders: [traded("buy", 4)] }, "none"], ["you sold some", { held: 1, orders: [traded("sell", 3)] }, "none"],
    ["an order that never filled explains nothing", { last: 10, held: 8, orders: [traded("buy", 0)] }, "shares 2-for-1"],
    ["neither does one in another stock", { last: 10, held: 8, orders: [traded("buy", 4, undefined, "OTHER")] }, "shares 2-for-1"],
    ["nor one from before that account reading", { last: 10, held: 8, orders: [traded("buy", 4, new Date("2027-01-04T15:00:00Z"))] }, "shares 2-for-1"],
    ["an order that doesn't add up", { last: 10, held: 9, orders: [traded("buy", 4)] }, "unclear"],
    ["an order that doesn't add up, though the count alone would fit a split", { last: 10, held: 8, orders: [traded("buy", 1)] }, "unclear"],
  ])("%s: %s", async (_, over, want) => { expect(await look(over)).toBe(want); });

  it("compares with the account before today, and without one the count says nothing", async () => {
    await account(8, new Date("2027-01-05T14:00:00Z")); // this morning's reading already has the new shares
    expect(await look({ last: 10, held: 8 })).toBe("shares 2-for-1");
    await db.portfolioSnapshot.deleteMany({ where: { ts: YESTERDAY } });
    expect(await look({ last: 10, held: 8 })).toBe("none");
    await account(4, YESTERDAY, "OTHER");
    expect(await look({ last: 10, held: 8 })).toBe("none");
  });
  it("doesn't find the same split twice, even while the past prices or the shares are late", async () => {
    const sign = await lookForSplit(db, "TEST", reading({ last: 10, held: 8 }), NOW);
    if (sign.kind !== "split") throw new Error("no split");
    await saveSplit(db, "TEST", sign.ratio, sign.proof, sign.stored, NOW);
    expect(await look({ last: 10, held: 8 })).toBe("none"); // past prices still old
    expect(await look({ last: 10, held: 8, closes: halved })).toBe("none"); // caught up
    expect(await look({ last: 10, held: 4, closes: halved })).toBe("unclear"); // the shares aren't there yet
  });
});

// ---- Daily prices ----

/** A provider that gives these closes, one per day of HISTORY plus today's if asked. */
function daily(closes: Record<string, number[]>, days = HISTORY.map((b) => b.ts)): MarketDataProvider {
  const bars: BarInput[] = Object.entries(closes).flatMap(([symbol, list]) => list.map((c, i) => ({ symbol, interval: "day" as const, ts: days[i], open: c, high: c, low: c, close: c, volume: 500 })));
  return { name: "t", getDailyBars: async (symbols) => bars.filter((b) => symbols.includes(b.symbol)), getQuotes: async () => [], getPortfolio: async () => { throw new Error("no"); }, getEarnings: async (_s, w) => ({ ...w, events: [] }) };
}
const fetchBars = (provider: MarketDataProvider, now = NOW, symbols = ["TEST"]) => ingestDailyBars(db, { provider, now, symbols, range: { from: HISTORY[0].ts, to: now } });

describe("the daily price fetch", () => {
  const before = Array.from({ length: 30 }, (_, i) => ({ ts: new Date(Date.UTC(2026, 9, 1 + i)), close: 24 })); // older than any refetch
  beforeEach(async () => { await addHistory(db, "TEST", [...before, ...HISTORY]); });

  it("finds a split and puts the whole history on the new scale", async () => {
    expect(await fetchBars(daily({ TEST: HISTORY.map(() => 10) }))).toMatchObject({ status: "ok", written: 10 });
    expect(await loadSplits(db, ["TEST"])).toMatchObject([{ num: 2, den: 1, proof: "prices", foundAt: NOW }]);
    const bars = await db.bar.findMany({ where: { symbol: "TEST" }, orderBy: { ts: "asc" } });
    expect(bars.map((b) => b.close)).toEqual([...before.map(() => 12), ...HISTORY.map(() => 10)]);
    expect(bars[0].volume).toBe(2000);
    // The next fetch gives the same prices, so there's nothing to find.
    await fetchBars(daily({ TEST: HISTORY.map(() => 10) }), later(DAY));
    expect(await db.stockSplit.count()).toBe(1);
  });
  it("a crash is only a new low price", async () => {
    await fetchBars(daily({ TEST: [...HISTORY.map(() => 20), 9] }, [...HISTORY.map((b) => b.ts), new Date("2027-01-05")]));
    expect(await db.stockSplit.count()).toBe(0);
    expect((await storedCloses(db, "TEST", 2)).map((b) => b.close)).toEqual([20, 9]);
  });
  it("a corrected price is still taken over", async () => {
    await fetchBars(daily({ TEST: HISTORY.map((_, i) => (i === 4 ? 21 : 20)) }));
    expect(await db.stockSplit.count()).toBe(0);
    expect((await storedCloses(db, "TEST"))[9].close).toBe(21);
  });
  it.each([
    ["odd changes", async () => {}, 15.96, "no stock split explains"],
    ["a split during an unfinished order", async () => { await bought(db, { status: "open", filledQty: 0, finishedAt: null }); }, 10, "couldn't be saved yet"],
    ["prices behind a split the shares proved", async () => { await saveSplit(db, "TEST", r(1, 2), "shares", await storedCloses(db, "TEST"), later(-DAY)); }, 20, "don't show its stock split yet"],
  ])("%s: keeps that stock's old prices, says why, and still saves the others", async (_, prepare, price, reason) => {
    await prepare(); await addHistory(db, "OTHER");
    const had = await db.bar.findMany({ where: { symbol: "TEST" } });
    const splits = await db.stockSplit.count();
    const result = await fetchBars(daily({ TEST: HISTORY.map(() => price), OTHER: HISTORY.map(() => 20.1) }), NOW, ["TEST", "OTHER"]);
    expect(result).toMatchObject({ status: "partial", written: 10, rejected: [{ symbol: "TEST", reason: expect.stringContaining(reason) }] });
    expect(await db.bar.findMany({ where: { symbol: "TEST" } })).toEqual(had);
    expect((await storedCloses(db, "OTHER"))[0].close).toBe(20.1);
    expect(await db.stockSplit.count()).toBe(splits);
  });
  it("a split, a stock kept back and one left out of the same answer each get their own result", async () => {
    await addHistory(db, "ODD"); await addHistory(db, "GONE");
    const result = await fetchBars(daily({ TEST: HISTORY.map(() => 10), ODD: HISTORY.map(() => 15.96) }), NOW, ["TEST", "ODD", "GONE"]);
    expect(result).toMatchObject({ status: "partial", written: 10 });
    expect(result.rejected).toEqual([
      { symbol: "GONE", reason: "no daily bars returned" },
      { symbol: "ODD", reason: expect.stringContaining("no stock split explains") },
    ]);
    expect((await db.stockSplit.findMany()).map((s) => s.symbol)).toEqual(["TEST"]);
    for (const symbol of ["ODD", "GONE"]) expect((await storedCloses(db, symbol))[0].close).toBe(20);
  });
  it("a stock with no history yet just gets one", async () => {
    await db.bar.deleteMany();
    expect(await fetchBars(daily({ TEST: HISTORY.map(() => 10) }))).toMatchObject({ status: "ok", written: 10 });
    expect(await db.stockSplit.count()).toBe(0);
  });
  it("finds a second split on top of the first", async () => {
    await fetchBars(daily({ TEST: HISTORY.map(() => 10) }));
    await fetchBars(daily({ TEST: HISTORY.map(() => 100) }), later(DAY));
    expect((await loadSplits(db, ["TEST"])).map(ratioText)).toEqual(["2-for-1", "1-for-10"]);
    expect((await storedCloses(db, "TEST", 40))[0].close).toBeCloseTo(120);
  });
});

describe("the screen", () => {
  it("reads the same on either side of a split, and is run again after one the order process found", async () => {
    const bars = walk(5, 700, "2024-04-01").filter((b) => b.ts < new Date("2027-01-05"));
    await db.bar.createMany({ data: bars.map((b) => ({ ...b, symbol: "TEST", interval: "day", fetchedAt: NOW })) });
    const run = await db.ingestRun.create({ data: { kind: "bars", provider: "t", startedAt: NOW, status: "ok" } });
    const read = async () => {
      const { id, sourceIngestId } = await runScreen(db, { asOf: NOW });
      const [row] = await db.screenResult.findMany({ where: { screenRunId: id }, include: { backtests: true } });
      return { id, sourceIngestId, score: row.score, passed: row.passed, stop: row.stop, trades: row.backtests.map((b) => [b.samples, b.hits]) };
    };
    const first = await read();
    expect(first.sourceIngestId).toBe(run.id);
    expect(await screenTick(db, NOW)).toBeNull();
    await saveSplit(db, "TEST", TWO, "shares", await storedCloses(db, "TEST"), new Date((await db.screenRun.findFirstOrThrow({ orderBy: { id: "desc" } })).ts.getTime() + 1));
    await new Promise((r) => setTimeout(r, 5));
    expect(await screenTick(db, NOW)).not.toBeNull();
    expect(await screenTick(db, NOW)).toBeNull(); // once is enough
    const second = await read();
    expect(second.id).not.toBe(first.id);
    expect(second.score).toBeCloseTo(first.score, 6);
    expect(second).toMatchObject({ passed: first.passed, trades: first.trades });
    if (first.stop !== null) expect(second.stop!).toBeCloseTo(first.stop / 2, 6);
  });
});

describe("the agent's scores", () => {
  const day = (d: number) => new Date(Date.UTC(2027, 0, d));
  const AT = new Date("2027-01-06T15:00:00Z");
  const bar = (symbol: string, ts: Date, close: number) => ({ symbol, interval: "day", ts, open: close, high: close, low: close, close, volume: 1, fetchedAt: ts });
  /** A pick at $20 on Jan 5, and a benchmark at $100. The next day they close at 21 and 101. */
  beforeEach(async () => {
    await addPick(db, { benchmark: "BENCH" });
    await db.symbol.create({ data: { symbol: "BENCH" } });
  });
  const bars = (test: [number, number], bench: [number, number] = [100, 101]) => db.bar.createMany({ data: [bar("TEST", day(5), test[0]), bar("TEST", day(6), test[1]), bar("BENCH", day(5), bench[0]), bar("BENCH", day(6), bench[1])] });
  const split = (symbol: string, foundAt: Date, num = 2, den = 1) => db.stockSplit.create({ data: { symbol, num, den, foundAt, proof: "prices" } });
  const score = async () => { await scoreSuggestions(db, new Date("2027-01-07T15:00:00Z")); return db.suggestionScore.findFirst(); };

  it("without a split", async () => { await bars([20, 21]); expect((await score())!.returnPct).toBeCloseTo(5); });
  it("after a 2-for-1, a 5% gain is still a 5% gain, not a 47% loss", async () => {
    await bars([10, 10.5]); await split("TEST", AT);
    expect((await score())!.returnPct).toBeCloseTo(5);
  });
  it("after a reverse split too, and when the benchmark splits", async () => {
    await bars([200, 210], [50, 50.5]); await split("TEST", AT, 1, 10); await split("BENCH", AT);
    const s = (await score())!;
    expect([s.returnPct, s.benchmarkReturnPct]).toEqual([expect.closeTo(5), expect.closeTo(1)]);
  });
  it("a split from before the pick changes nothing", async () => {
    await bars([20, 21]); await split("TEST", new Date("2026-12-20T15:00:00Z"));
    expect((await score())!.returnPct).toBeCloseTo(5);
  });
  it.each([["before the pick that day", "2027-01-05T13:00:00Z"], ["after it that day", "2027-01-05T21:30:00Z"]])("isn't given when the split was found %s", async (_, at) => {
    await bars([10, 10.5]); await split("TEST", new Date(at));
    expect(await score()).toBeNull();
  });
  it("isn't given when the price was already on the new scale, or the benchmark's scale is uncertain", async () => {
    await bars([20, 21]); await split("TEST", AT); // priced at $20 after the split, which was found a day late
    expect(await score()).toBeNull();
    await db.stockSplit.deleteMany(); await split("BENCH", new Date("2027-01-05T13:00:00Z"));
    expect(await score()).toBeNull();
  });
});
