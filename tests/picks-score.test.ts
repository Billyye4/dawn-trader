// Scoring your own picks by hand-worked examples, and the published verdict.
// All prices are made up.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { isTradingDay } from "@/lib/market-calendar";
import { monthStatus, points, verdictText } from "@/lib/picks/describe";
import { PICKS_V1 } from "@/lib/picks/policy";
import { groupOf, judge, loadPicks, Prices, similarStocks, type JudgedRow, type PriceDay, type ScoredPick } from "@/lib/picks/score";
import { t95 } from "@/lib/research/stats";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await db.myPick.deleteMany(); await db.bar.deleteMany(); await db.symbol.deleteMany(); });

const FETCHED = new Date("2027-06-30T12:00:00Z");
/** Trading days from 2026-10-01, holidays left out. */
const DAYS: string[] = [];
for (let t = Date.parse("2026-10-01"); DAYS.length < 180; t += 86_400_000) { const d = new Date(t).toISOString().slice(0, 10); if (isTradingDay(d)) DAYS.push(d); }
const START = DAYS.indexOf("2027-01-05");
const LATER = new Date("2027-06-30T15:00:00Z");
const OTHERS = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG"];

/** Bars at a steady $100 whose high and low are `wild` apart, with some closes replaced. */
function steady(wild: number, closes: Record<number, number | null> = {}, count = DAYS.length): PriceDay[] {
  return DAYS.slice(0, count).flatMap((d, i) => {
    const c = closes[i] === undefined ? 100 : closes[i];
    return c === null ? [] : [{ ts: new Date(`${d}T00:00:00Z`), open: c, high: c + wild / 2, low: c - wild / 2, close: c, volume: 1, fetchedAt: FETCHED }];
  });
}
async function store(symbol: string, bars: PriceDay[]) {
  await db.symbol.upsert({ where: { symbol }, create: { symbol }, update: {} });
  await db.bar.createMany({ data: bars.map((b) => ({ ...b, symbol, interval: "day" })) });
}
const add = (over: object = {}) => db.myPick.create({ data: { symbol: "PICK", reason: "news", note: "Made up", bought: true, watched: OTHERS, createdAt: new Date("2027-01-05T17:30:00Z"), ...over } });
/** SPY gains 2% over the month, the pick 10%, and the five closest stocks 1% to 5%. */
async function market(over: Record<string, PriceDay[]> = {}) {
  const month = START + 21, all: Record<string, PriceDay[]> = {
    SPY: steady(1, { [month]: 102 }), PICK: steady(3, { [month]: 110 }),
    AAA: steady(3.1, { [month]: 101 }), BBB: steady(2.9, { [month]: 102 }), CCC: steady(3.2, { [month]: 103 }), DDD: steady(2.8, { [month]: 104 }), EEE: steady(3.3, { [month]: 105 }),
    FFF: steady(9, { [month]: 200 }), GGG: steady(0.2, { [month]: 50 }), ...over,
  };
  for (const [symbol, bars] of Object.entries(all)) await store(symbol, bars);
}
const one = async (now = LATER) => (await loadPicks(db, now)).picks[0];

describe("one pick's month", () => {
  it("is its gain less SPY's, and less the average of the five that move alike", async () => {
    await market(); await add();
    const p = await one();
    expect(p).toMatchObject({ startDay: "2027-01-05", start: START, similarTo: ["AAA", "BBB", "CCC", "DDD", "EEE"] });
    expect(p.month.spy).toBeCloseTo(8); // 10% less 2%
    expect(p.month.similar).toBeCloseTo(7); // 10% less the average of 1% to 5%
    expect(p.quarter.spy).toBeCloseTo(0); // everything is back at $100 by day 63
  });

  it("measures three months the same way", async () => {
    await market({ PICK: steady(3, { [START + 63]: 130 }), SPY: steady(1, { [START + 63]: 90 }) }); await add();
    const p = await one();
    expect(p.quarter.spy).toBeCloseTo(40);
    expect(p.quarter.similar).toBeCloseTo(30);
  });

  it.each([
    ["just before the close", "2027-01-05T20:59:59Z", "2027-01-05"],
    ["at the close", "2027-01-05T21:00:00Z", "2027-01-06"],
    ["on a Saturday before a holiday Monday", "2027-01-16T17:00:00Z", "2027-01-19"],
    ["on a holiday", "2027-01-18T17:00:00Z", "2027-01-19"],
    ["after 1 PM on a short day", "2026-11-27T18:30:00Z", "2026-11-30"],
  ])("starts a pick logged %s on the right day", async (_name, at, day) => {
    await market(); await add({ createdAt: new Date(at) });
    const p = await one();
    expect(p.startDay).toBe(day);
    expect(p.elapsed).toBe(DAYS.filter((d) => d > day && d < "2027-06-30").length);
  });

  it("ignores the price when it was logged: only closes count", async () => {
    await market({ PICK: steady(3, { [START - 1]: 50, [START]: 100, [START + 1]: 100, [START + 21]: 110 }) }); await add();
    expect((await one()).month.spy).toBeCloseTo(8);
  });

  it("waits until day 21 has closed, and never counts today's unfinished bar", async () => {
    await market(); await add();
    const day21 = DAYS[START + 21];
    expect((await one(new Date(`${day21}T22:00:00Z`))).month).toEqual({ spy: null, similar: null });
    expect((await one(new Date(`${DAYS[START + 22]}T15:00:00Z`))).month.spy).toBeCloseTo(8);
  });

  it("waits when a price is missing instead of using the day beside it", async () => {
    await market({ PICK: steady(3, { [START + 21]: null, [START + 20]: 300, [START + 22]: 300 }) }); await add();
    expect((await one()).month).toEqual({ spy: null, similar: null });
  });

  it("waits for a similar stock's missing price instead of swapping in another", async () => {
    await market({ CCC: steady(3.2, { [START + 21]: null }) }); await add();
    const p = await one();
    expect(p.similarTo).toContain("CCC");
    expect(p.month.spy).toBeCloseTo(8);
    expect(p.month.similar).toBeNull();
    expect((await loadPicks(db, LATER)).judgement.picks).toBe(0);
  });

  it("scores a stock with little history against SPY only", async () => {
    await market({ PICK: steady(3, { [START + 21]: 110 }).slice(START - 14) }); await add();
    const p = await one();
    expect(p.similarTo).toBeNull();
    expect(p.month.spy).toBeCloseTo(8);
    expect(p.month.similar).toBeNull();
    expect(monthStatus(p)).toMatch(/doesn't count toward the verdict/);
  });
  it("needs 15 days of history, and no more", async () => {
    await market({ PICK: steady(3, { [START + 21]: 110 }).slice(START - 15) }); await add();
    expect((await one()).month.similar).toBeCloseTo(7);
  });

  it("isn't scored when it was withdrawn", async () => {
    await market(); await add({ withdrawnAt: new Date("2027-01-05T18:00:00Z") });
    const r = await loadPicks(db, LATER);
    expect(r.picks[0].month).toEqual({ spy: null, similar: null });
    expect(r.judgement.picks).toBe(0);
  });

  it("is waiting to start before the first close, and with no prices at all", async () => {
    await add();
    expect(await one(new Date("2027-01-05T18:00:00Z"))).toMatchObject({ start: null, elapsed: null, month: { spy: null, similar: null } });
    expect((await loadPicks(db, LATER)).judgement.verdict).toBe("collecting");
  });
  it("copes with no picks and a damaged watchlist", async () => {
    expect(await loadPicks(db, LATER)).toMatchObject({ picks: [], judgement: { verdict: "collecting", picks: 0 } });
    await market(); await add({ watched: { not: "a list" } });
    expect((await one()).similarTo).toBeNull();
  });
});

describe("selling", () => {
  it("compares the stock with SPY while held, and over the month after", async () => {
    const sale = START + 10;
    await market({ PICK: steady(3, { [sale]: 120, [sale + 21]: 90 }), SPY: steady(1, { [sale]: 105, [sale + 21]: 105 }) });
    await add({ soldAt: new Date(`${DAYS[sale]}T17:00:00Z`), saleReason: "trailing" });
    const p = await one();
    expect(p.held).toBeCloseTo(15); // +20% less +5%
    expect(p.afterSale).toBeCloseTo(-25); // 120 to 90, with SPY flat
  });
  it("has no holding result when it's sold the day it starts", async () => {
    await market(); await add({ soldAt: new Date("2027-01-05T18:00:00Z"), saleReason: "market" });
    const p = await one();
    expect(p.held).toBeNull();
    expect(p.afterSale).toBeCloseTo(8);
  });
  it("doesn't change the one-month score", async () => {
    await market(); await add({ soldAt: new Date(`${DAYS[START + 3]}T17:00:00Z`), saleReason: "market" });
    expect((await one()).month.spy).toBeCloseTo(8);
  });
});

describe("a possible split", () => {
  const halved = (fetched: Date) => steady(3).map((b, i) => (i >= START + 5 ? { ...b, close: 50, open: 50, high: 51.5, low: 48.5 } : { ...b, fetchedAt: fetched }));
  it("holds the score back while neighbouring prices came from different fetches", async () => {
    await market({ PICK: halved(new Date("2027-01-20T12:00:00Z")) }); await add();
    expect((await one()).month).toEqual({ spy: null, similar: null });
    expect(monthStatus(await one())).toMatch(/being checked/);
  });
  it("counts the fall as real once the whole history was fetched together", async () => {
    await market({ PICK: halved(FETCHED) }); await add();
    expect((await one()).month.spy).toBeCloseTo(-52);
  });
});

describe("similar stocks", () => {
  const series = (over: Record<string, PriceDay[]> = {}) => new Map(Object.entries({
    SPY: steady(1), PICK: steady(3), AAA: steady(3.1), BBB: steady(2.9), CCC: steady(3.2), DDD: steady(2.8), EEE: steady(3.3), FFF: steady(9), GGG: steady(0.2), ...over,
  }));
  const pickOf = (m: Map<string, PriceDay[]>, watched = OTHERS) => similarStocks(new Prices("SPY", m), "PICK", watched, START);

  it("never depend on any price from the start day on", () => {
    const before = pickOf(series());
    fc.assert(fc.property(fc.array(fc.double({ min: 1, max: 1000, noNaN: true }), { minLength: 9, maxLength: 9 }), fc.integer({ min: 0, max: 60 }), (prices, after) => {
      const changed = new Map([...series()].map(([s, bars], k) => [s, bars.map((b, i) => (i >= START + after ? { ...b, close: prices[k], high: prices[k] * 2, low: prices[k] / 2 } : b))]));
      expect(pickOf(changed)).toEqual(before);
    }), { numRuns: 60 });
  });
  it("never include the pick itself, SPY or a repeat", () => {
    expect(pickOf(series({ SPY: steady(3) }), [...OTHERS, "PICK", "SPY", "AAA"])).toEqual(["AAA", "BBB", "CCC", "DDD", "EEE"]);
  });
  it("leave out one with no price the day before, and give up below five", () => {
    const m = series({ AAA: steady(3.1, { [START - 1]: null }) });
    expect(pickOf(m)).toEqual(["BBB", "CCC", "DDD", "EEE", "GGG"]);
    expect(pickOf(m, ["AAA", "BBB", "CCC", "DDD", "EEE"])).toBeNull();
  });
  it("settle an exact tie by symbol", () => {
    const same = Object.fromEntries(OTHERS.map((s) => [s, steady(3)]));
    expect(pickOf(series(same), [...OTHERS].reverse())).toEqual(["AAA", "BBB", "CCC", "DDD", "EEE"]);
  });
  it("compare the move with the price, not in dollars", () => {
    const cheap = steady(1).map((b) => ({ ...b, close: 10, high: 11.5, low: 8.5 })); // $3 a day, like PICK, but on a $10 stock that's 30%
    expect(pickOf(series({ FFF: steady(2.7), AAA: cheap }))).toEqual(["BBB", "CCC", "DDD", "EEE", "FFF"]);
  });
  it("stay the same when the watchlist changes later", async () => {
    await market(); await add();
    const before = await one();
    await db.symbol.updateMany({ data: { onWatchlist: false } });
    await store("ZZZ", steady(3));
    await db.symbol.update({ where: { symbol: "ZZZ" }, data: { onWatchlist: true } });
    expect(await one()).toEqual(before);
  });
});

/** `n` picks, `perDay` a day, `gap` trading days apart. */
const rows = (n: number, value: (i: number) => { spy: number; similar: number }, gap = 3, perDay = 1): JudgedRow[] =>
  Array.from({ length: n }, (_, i) => { const at = Math.floor(i / perDay) * gap; return { symbol: `S${i}`, start: at, startDay: `D${String(at).padStart(4, "0")}`, endDay: day(at + 21), ...value(i) }; });
const day = (i: number) => new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10);
const good = (i: number) => ({ spy: 5 + (i % 2), similar: 5 + (i % 3) });
const DURING = "2027-12-22", AFTER = "2027-12-23";

describe("the verdict", () => {
  it("waits for 40 picks, 20 days and 5 stretches", () => {
    expect(judge(rows(39, good), DURING)).toMatchObject({ verdict: "collecting", picks: 39, judgedOn: null });
    expect(judge(rows(40, good), DURING)).toMatchObject({ verdict: "pass", picks: 40, days: 40, stretches: 6 });
    expect(judge(rows(57, good, 6, 3), DURING)).toMatchObject({ verdict: "collecting", days: 19, stretches: 6 });
    expect(judge(rows(60, good, 6, 3), DURING)).toMatchObject({ verdict: "pass", days: 20 });
    expect(judge(rows(84, good, 1), DURING)).toMatchObject({ verdict: "collecting", days: 84, stretches: 4 });
    expect(judge(rows(85, good, 1), DURING)).toMatchObject({ verdict: "pass", stretches: 5 });
  });

  it("needs all three conditions", () => {
    const v = (f: (i: number) => { spy: number; similar: number }) => judge(rows(40, f), DURING);
    expect(v((i) => ({ ...good(i), spy: -1 }))).toMatchObject({ verdict: "fail", aboveSpy: false, aboveSimilar: true, lowAboveZero: true });
    expect(v((i) => ({ spy: 5, similar: -good(i).similar }))).toMatchObject({ verdict: "fail", aboveSpy: true, aboveSimilar: false, lowAboveZero: false });
    expect(v((i) => ({ spy: 5, similar: Math.floor((i * 3) / 21) % 2 ? 30 : -20 }))).toMatchObject({ verdict: "fail", aboveSpy: true, aboveSimilar: true, lowAboveZero: false });
  });
  it("doesn't pass at exactly zero", () => {
    expect(judge(rows(40, () => ({ spy: 0, similar: 5 })), DURING)).toMatchObject({ verdict: "fail", aboveSpy: false });
    expect(judge(rows(40, () => ({ spy: 5, similar: 0 })), DURING)).toMatchObject({ verdict: "fail", aboveSimilar: false, lowAboveZero: false });
  });

  it("makes the range 1.25 times a usual one, grouped by stretch", () => {
    // 50 picks, a trading day apart in pairs of stretches, each stretch all one value: worked out by hand below.
    const list = Array.from({ length: 50 }, (_, i): JudgedRow => { const s = Math.floor(i / 10); return { symbol: `S${i}`, start: s * 21 + (i % 10), startDay: `D${i}`, endDay: day(s * 21 + (i % 10) + 21), spy: 1, similar: s * 2 }; });
    const j = judge(list, AFTER);
    expect(j).toMatchObject({ picks: 41, stretches: 5 }); // complete when the first pick of the fifth stretch is scored
    const counts = [10, 10, 10, 10, 1], mean = (0 * 10 + 2 * 10 + 4 * 10 + 6 * 10 + 8) / 41;
    const se = Math.sqrt((5 / 4) * counts.reduce((sum, n, s) => sum + (n * (s * 2 - mean)) ** 2, 0)) / 41;
    expect(j.meanSimilar).toBeCloseTo(mean, 10);
    expect(j.low).toBeCloseTo(mean - 1.25 * 2.776 * se, 10);
    expect(j.high).toBeCloseTo(mean + 1.25 * 2.776 * se, 10);
  });

  it("is given once: later picks, good or bad, never change it", () => {
    const first = judge(rows(40, good), DURING);
    const more = rows(80, (i) => (i < 40 ? good(i) : { spy: -90, similar: -90 }), 3);
    expect(judge(more, DURING)).toEqual(first);
    expect(judge(more, AFTER)).toEqual(first);
  });

  it("judges what there is after the deadline, from 20 picks", () => {
    expect(judge(rows(20, good, 6), DURING).verdict).toBe("collecting");
    expect(judge(rows(20, good, 6), AFTER)).toMatchObject({ verdict: "pass", judgedOn: "2027-12-22", picks: 20 });
    expect(judge(rows(19, good, 6), AFTER).verdict).toBe("not-enough");
    expect(judge(rows(39, good, 1), AFTER)).toMatchObject({ verdict: "not-enough", stretches: 2 });
    expect(judge([], AFTER)).toMatchObject({ verdict: "not-enough", picks: 0, meanSpy: null });
  });
  it("leaves out picks that finish after the deadline", () => {
    const late = rows(20, good, 6).map((r, i) => (i === 19 ? { ...r, endDay: "2027-12-23" } : r));
    expect(judge(late, AFTER)).toMatchObject({ verdict: "not-enough", picks: 19 });
  });

  it("counts the same stock starting on the same day once", () => {
    const twice = rows(39, good).flatMap((r) => [r, r]);
    expect(judge(twice, DURING)).toMatchObject({ verdict: "collecting", picks: 39 });
  });
  it("gives the same answer in any order", () => {
    const list = rows(60, (i) => ({ spy: (i * 7) % 11, similar: ((i * 5) % 13) - 4 }));
    fc.assert(fc.property(fc.shuffledSubarray(list, { minLength: 60, maxLength: 60 }), (mixed) => {
      const a = judge(mixed, DURING), b = judge(list, DURING);
      expect(a.verdict).toBe(b.verdict);
      expect(a.low).toBeCloseTo(b.low!, 9);
    }), { numRuns: 30 });
  });
  it("runs from stored picks too", async () => {
    await market(); await add();
    expect((await loadPicks(db, LATER)).judgement).toMatchObject({ verdict: "collecting", picks: 1, days: 1, stretches: 1, low: null });
  });
});

it("matches the published note", () => {
  expect(PICKS_V1).toEqual({ version: "my-picks-v1", benchmark: "SPY", days: 21, longDays: 63, similar: 5, historyBars: 60, minPicks: 40, minDays: 20, minStretches: 5, deadline: "2027-12-22", minAtDeadline: 20, width: 1.25 });
  expect(Object.isFrozen(PICKS_V1)).toBe(true);
});

it("knows Student's t", () => {
  expect([1, 4, 25, 400].map(t95)).toEqual([12.706, 2.776, 2.06, 2.06]);
  for (const bad of [0, -1, 1.5, NaN]) expect(() => t95(bad)).toThrow();
});

describe("the page's words", () => {
  const p = (over: Partial<ScoredPick> = {}): ScoredPick => ({
    id: 1, symbol: "PICK", reason: "news", note: "n", bought: true, createdAt: new Date("2027-01-05T17:30:00Z"), withdrawnAt: null, soldAt: null, saleReason: null,
    startDay: "2027-01-05", start: 5, elapsed: 30, similarTo: OTHERS.slice(0, 5), month: { spy: 3.2, similar: -1 }, quarter: { spy: null, similar: null }, held: null, afterSale: null, ...over,
  });
  it("say where a score stands", () => {
    expect(monthStatus(p())).toBe("+3.20 points against SPY after a month, and −1.00 points against similar stocks.");
    expect(monthStatus(p({ start: null, elapsed: null }))).toBe("Scoring starts at the close on Tuesday, Jan 5.");
    const none = { month: { spy: null, similar: null } };
    expect(monthStatus(p({ ...none, elapsed: 20 }))).toBe("Day 20 of 21.");
    expect(monthStatus(p({ ...none, elapsed: 21 }))).toMatch(/Waiting for a price/);
    expect(monthStatus(p({ month: { spy: 1, similar: null } }))).toMatch(/Waiting for a similar stock's price/);
    expect(monthStatus(p({ withdrawnAt: LATER }))).toMatch(/Withdrawn/);
    expect([points(0), points(null)]).toEqual(["0.00 points", null]);
  });
  it("never sound surer than the check is", () => {
    expect(verdictText(judge(rows(12, good), DURING))).toMatch(/Too few to judge yet: 12 of 40.*mostly luck/);
    expect(verdictText(judge(rows(40, good), DURING))).toMatch(/Nothing changes by itself/);
    expect(verdictText(judge(rows(40, () => ({ spy: -1, similar: -1 })), DURING))).toMatch(/not proof/);
    expect(verdictText(judge([], AFTER))).toMatch(/No verdict/);
  });
  it("average only picks that have both numbers", () => {
    expect(groupOf("All", [p(), p({ month: { spy: 5, similar: 3 } }), p({ month: { spy: 99, similar: null } })])).toEqual({ label: "All", picks: 3, scored: 2, spy: 4.1, similar: 1 });
    expect(groupOf("None", [])).toEqual({ label: "None", picks: 0, scored: 0, spy: null, similar: null });
  });
});

it("keeps your picks away from the agent, the screen, the checklist and orders", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const watched = ["mcp-server", "src/lib/agent", "src/lib/screen", "src/lib/checklist", "src/lib/approvals", "src/lib/execution", "src/lib/broker", "src/lib/backtest", "src/lib/alerts"].flatMap(files);
  expect(watched.length).toBeGreaterThan(30);
  for (const f of watched) expect(readFileSync(f, "utf8"), f).not.toMatch(/MyPick|myPick|lib\/picks/);
});
