// The 1D chart's 15-minute candles: when Dawn asks for them, which it accepts
// and keeps, and what the chart gets. Stocks and prices are made up.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dayCandles } from "@/lib/dashboard/day-candles";
import { health, recentActivity } from "@/lib/dashboard/today";
import { loadDawnUse } from "@/lib/dashboard/claude-use";
import { candlesToAsk, ingestCandles, KEEP_DAYS } from "@/lib/ingest/candles";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import type { CandleAnswer, DateRange, QuarterHourInput } from "@/lib/ingest/types";
import { etToUtc } from "@/lib/worker/schedule";
import { type Attempt, type AttemptKey, tick } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

/** A market date and time, like "2026-12-23 09:30". */
const et = (text: string) => {
  const [date, time] = text.split(" ");
  const [h, m] = time.split(":").map(Number);
  return etToUtc(date, h * 60 + m);
};
const MIN = 60_000;
const SYMBOLS = ["TESTA", "TESTB"];

beforeEach(async () => {
  for (const table of [db.intradayBar, db.bar, db.quote, db.portfolioSnapshot, db.ingestRun, db.symbol] as { deleteMany(): Promise<unknown> }[]) await table.deleteMany();
  for (const symbol of SYMBOLS) await db.symbol.create({ data: { symbol, onWatchlist: true } });
});

const candle = (at: string | Date, over: Partial<QuarterHourInput> = {}): QuarterHourInput => ({
  symbol: "TESTA", ts: typeof at === "string" ? et(at) : at, open: 100, high: 101, low: 99, close: 100.5, volume: 1200, ...over,
});
const save = (at: string, over: Partial<QuarterHourInput> = {}) => {
  const c = candle(at, over);
  return db.intradayBar.create({ data: { ...c, fetchedAt: c.ts } });
};
/** Every finished candle of a window, for these stocks. */
const full = ({ from, to }: DateRange, symbols = SYMBOLS) => symbols.flatMap((symbol) =>
  Array.from({ length: (to.getTime() - from.getTime()) / (15 * MIN) }, (_, i) => candle(new Date(from.getTime() + i * 15 * MIN), { symbol, volume: 1000 + i })));
const giving = (answer: CandleAnswer | null) => Object.assign(new FakeProvider(), { takeCandles: () => answer });
const ingest = (now: string, candles: QuarterHourInput[], window: DateRange, problems: string[] = []) =>
  ingestCandles(db, { provider: giving({ candles, problems }), now: et(now), symbols: SYMBOLS, window });
const day = (date: string, to: string): DateRange => ({ from: et(`${date} 09:30`), to: et(`${date} ${to}`) });
const stored = async () => (await db.intradayBar.findMany({ orderBy: [{ symbol: "asc" }, { ts: "asc" }] })).map((c) => `${c.symbol} ${c.ts.toISOString().slice(5, 16)}`);

describe("which candles to ask for", () => {
  it.each([
    ["before the open", "2026-12-23 09:00", null],
    ["at the open", "2026-12-23 09:30", null],
    ["before the first one is finished", "2026-12-23 09:44", null],
    ["when the first one is finished", "2026-12-23 09:45", ["09:30", "09:45"]],
    ["mid-morning", "2026-12-23 10:22", ["09:30", "10:15"]],
    ["just before the close", "2026-12-23 15:59", ["09:30", "15:45"]],
    ["at the close", "2026-12-23 16:00", ["09:30", "16:00"]],
    ["in the evening", "2026-12-23 18:40", ["09:30", "16:00"]],
  ])("%s", async (_, now, window) => {
    expect(await candlesToAsk(db, et(now))).toEqual(window && { from: et(`2026-12-23 ${window[0]}`), to: et(`2026-12-23 ${window[1]}`) });
  });

  it.each([
    ["after an early close", "2026-12-24 13:20", "2026-12-24", "13:00"],
    ["on a holiday, for the day before", "2026-12-25 12:00", "2026-12-24", "13:00"],
    ["on a Sunday night, for Friday", "2026-12-20 20:30", "2026-12-18", "16:00"],
    ["overnight, for the day that ended", "2026-12-23 01:00", "2026-12-22", "16:00"],
    ["on the first market day after the clocks go forward", "2026-03-09 11:03", "2026-03-09", "11:00"],
    ["on the first market day after they go back", "2026-11-02 11:03", "2026-11-02", "11:00"],
  ])("%s", async (_, now, date, to) => {
    expect(await candlesToAsk(db, et(now))).toEqual(day(date, to));
  });

  it("once more after the close, and then no more until the next day", async () => {
    await save("2026-12-23 15:30");
    expect(await candlesToAsk(db, et("2026-12-23 16:40"))).not.toBeNull();
    await save("2026-12-23 15:45");
    for (const later of ["2026-12-23 16:40", "2026-12-23 23:00", "2026-12-24 09:40"]) expect(await candlesToAsk(db, et(later))).toBeNull();
    // Yesterday's last one doesn't count for today.
    expect(await candlesToAsk(db, et("2026-12-24 09:45"))).toEqual(day("2026-12-24", "09:45"));
  });

  it("during the day it keeps asking for all of them, since another stock's may be missing or corrected", async () => {
    await save("2026-12-23 10:00");
    expect(await candlesToAsk(db, et("2026-12-23 10:16"))).toEqual(day("2026-12-23", "10:15"));
  });

  it("the last one of a short day is the one before 1 PM", async () => {
    await save("2026-12-24 12:30");
    expect(await candlesToAsk(db, et("2026-12-24 13:05"))).not.toBeNull();
    await save("2026-12-24 12:45");
    expect(await candlesToAsk(db, et("2026-12-24 13:05"))).toBeNull();
  });

  it("at any moment: whole quarter hours of one day's market hours, all in the past", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: Date.UTC(2026, 0, 6), max: Date.UTC(2027, 11, 20) }), async (t) => {
      const window = await candlesToAsk(db, new Date(t));
      if (!window) return;
      const minutes = (window.to.getTime() - window.from.getTime()) / MIN;
      expect(minutes % 15).toBe(0);
      expect(minutes).toBeGreaterThanOrEqual(15);
      expect(minutes).toBeLessThanOrEqual(390);
      expect(window.to.getTime()).toBeLessThanOrEqual(t);
    }));
  });
});

describe("saving candles", () => {
  it("saves a full day: 26 a stock, 14 when the market closes early", async () => {
    const wednesday = day("2026-12-23", "16:00"), short = day("2026-12-24", "13:00");
    expect(await ingest("2026-12-23 16:40", full(wednesday), wednesday)).toMatchObject({ kind: "candles", status: "ok", written: 52, rejected: [] });
    expect(await ingest("2026-12-24 13:40", full(short), short)).toMatchObject({ status: "ok", written: 28 });
    expect((await stored()).slice(0, 1)).toEqual(["TESTA 12-23T14:30"]);
    expect((await stored()).at(-1)).toBe("TESTB 12-24T17:45");
  });

  it("fills in a morning the PC slept through", async () => {
    await ingest("2026-12-23 09:46", full(day("2026-12-23", "09:45")), day("2026-12-23", "09:45"));
    const noon = day("2026-12-23", "12:00");
    expect(await ingest("2026-12-23 12:03", full(noon), noon)).toMatchObject({ status: "ok", written: 18 });
    expect(await stored()).toHaveLength(20);
  });

  it("writes only what's new or changed, however often the day comes back", async () => {
    const window = day("2026-12-23", "10:30");
    const candles = full(window);
    await ingest("2026-12-23 10:31", candles, window);
    const before = await db.intradayBar.findMany();
    expect(await ingest("2026-12-23 10:46", candles, window)).toMatchObject({ status: "ok", written: 0 });
    expect(await db.intradayBar.findMany()).toEqual(before);
    const corrected = candles.map((c, i) => (i === 3 ? { ...c, close: 100.75 } : c));
    expect(await ingest("2026-12-23 11:01", corrected, window)).toMatchObject({ written: 1 });
    expect((await db.intradayBar.findFirst({ where: { symbol: "TESTA", ts: candles[3].ts } }))!.close).toBe(100.75);
    expect(await db.intradayBar.count()).toBe(8);
  });

  it.each([
    ["a price of zero", { open: 0 }, /./],
    ["a negative price", { low: -1 }, /./],
    ["a price that isn't a number", { close: Number.NaN }, /./],
    ["a high below its close", { high: 100.2 }, /high is below/],
    ["a low above its open", { low: 100.4 }, /low is above/],
    ["negative volume", { volume: -5 }, /./],
    ["a stock Dawn didn't ask for", { symbol: "OTHER" }, /not requested/],
    ["something that isn't a ticker", { symbol: "test a" }, /not a ticker/],
    ["a start off the quarter hour", { ts: et("2026-12-23 10:01") }, /quarter hour/],
    ["one from before the open", { ts: et("2026-12-23 09:15") }, /market hours/],
    ["one from after the close", { ts: et("2026-12-23 16:00") }, /market hours/],
    ["one from another day", { ts: et("2026-12-22 10:00") }, /market hours/],
  ])("refuses %s, and keeps the good ones", async (_, over, reason) => {
    const window = day("2026-12-23", "16:00");
    const result = await ingest("2026-12-23 17:00", [...full(window), candle("2026-12-23 10:00", over)], window);
    expect(result).toMatchObject({ status: "partial", written: 52 });
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toMatch(reason);
    expect(await db.intradayBar.count()).toBe(52);
  });

  it("copes with rows that aren't candles at all", async () => {
    const window = day("2026-12-23", "10:00");
    const result = await ingest("2026-12-23 10:01", [...full(window), null, "text", {}] as QuarterHourInput[], window);
    expect(result).toMatchObject({ status: "partial", written: 4 });
    expect(result.rejected).toHaveLength(3);
  });

  it("leaves out a candle that's still going, without calling it a problem", async () => {
    const window = day("2026-12-23", "10:15");
    const going = candle("2026-12-23 10:15", { symbol: "TESTB" });
    expect(await ingest("2026-12-23 10:29", [...full(window), going], window)).toMatchObject({ status: "ok", written: 6, rejected: [] });
    expect(await ingest("2026-12-23 10:30", [...full(window), going], window)).toMatchObject({ written: 1 });
  });

  it("the same candle twice in one answer is saved once, as it came last", async () => {
    const window = day("2026-12-23", "09:45");
    await ingest("2026-12-23 09:46", [...full(window), candle("2026-12-23 09:30", { close: 100.9 })], window);
    expect(await db.intradayBar.count()).toBe(2);
    expect((await db.intradayBar.findFirst({ where: { symbol: "TESTA" } }))!.close).toBe(100.9);
  });

  it("names a stock that came back with none, except in the first half hour", async () => {
    const late = day("2026-12-23", "10:15"), early = day("2026-12-23", "10:00");
    expect(await ingest("2026-12-23 10:01", full(early, ["TESTA"]), early)).toMatchObject({ status: "ok", written: 2 });
    expect(await ingest("2026-12-23 10:16", full(late, ["TESTA"]), late)).toMatchObject({
      status: "partial", written: 1, rejected: [{ symbol: "TESTB", reason: "no 15-minute candles returned" }],
    });
  });

  it("an empty answer is a failure, except in the first half hour", async () => {
    expect(await ingest("2026-12-23 09:46", [], day("2026-12-23", "09:45"))).toMatchObject({ status: "ok", written: 0 });
    expect(await ingest("2026-12-23 10:16", [], day("2026-12-23", "10:15"))).toMatchObject({ status: "failed", error: "no 15-minute candles came back" });
  });

  it("no answer is a failed run with the reason, and changes nothing", async () => {
    await save("2026-12-23 09:30");
    const window = day("2026-12-23", "11:00");
    expect(await ingest("2026-12-23 11:01", [], window, ["it was refused"])).toMatchObject({ status: "failed", error: "it was refused" });
    expect(await ingestCandles(db, { provider: giving(null), now: et("2026-12-23 11:01"), symbols: SYMBOLS, window })).toMatchObject({ status: "failed", error: expect.stringContaining("no answer") });
    expect(await stored()).toEqual(["TESTA 12-23T14:30"]);
  });

  it("a cut-short answer saves what came and says what happened", async () => {
    const window = day("2026-12-23", "10:00");
    expect(await ingest("2026-12-23 10:01", full(window), window, ["cut short"])).toMatchObject({ status: "partial", written: 4, rejected: [{ reason: "cut short" }] });
  });

  it("removes candles older than a week, and nothing else", async () => {
    const now = et("2026-12-23 10:00");
    const edge = new Date(now.getTime() - KEEP_DAYS * 86_400_000);
    for (const ts of [new Date(edge.getTime() - 15 * MIN), edge, et("2026-12-22 15:45")]) await db.intradayBar.create({ data: { ...candle(ts), fetchedAt: ts } });
    await db.bar.create({ data: { symbol: "TESTA", interval: "day", ts: new Date("2026-01-05"), open: 1, high: 1, low: 1, close: 1, volume: 1, fetchedAt: now } });
    await db.quote.create({ data: { symbol: "TESTA", ts: new Date("2026-01-05"), last: 1, fetchedAt: now } });
    await ingest("2026-12-23 10:00", full(day("2026-12-23", "09:45")), day("2026-12-23", "09:45"));
    expect(await stored()).toEqual(["TESTA 12-16T15:00", "TESTA 12-22T20:45", "TESTA 12-23T14:30", "TESTB 12-23T14:30"]);
    expect([await db.bar.count(), await db.quote.count()]).toEqual([1, 1]);
  });

  it("a failed fetch removes nothing, so the last good day stays on the chart", async () => {
    await save("2026-12-01 10:00");
    await ingest("2026-12-23 11:00", [], day("2026-12-23", "11:00"), ["down"]);
    expect(await db.intradayBar.count()).toBe(1);
  });

  it("go with their stock when it's removed", async () => {
    await save("2026-12-23 10:00");
    await db.symbol.delete({ where: { symbol: "TESTA" } });
    expect(await db.intradayBar.count()).toBe(0);
  });
});

describe("the worker's price run", () => {
  /** A made-up provider that notes what it was asked, in order. */
  function worker(now: Date, options: { candles?: (window: DateRange) => CandleAnswer; quotesDown?: boolean } = {}) {
    const log: string[] = [];
    let window: DateRange | null = null;
    const fake = new FakeProvider({ now: () => now });
    const provider = Object.assign(Object.create(fake) as FakeProvider, {
      combineNextQuotesWithPortfolio: () => void log.push("combine"),
      candlesWithNextQuotes: (symbols: string[], w: DateRange | null) => { window = w; if (w) log.push(`candles for ${symbols.join(",")}`); },
      getQuotes: async (symbols: string[]) => {
        log.push("quotes");
        if (options.quotesDown) throw new Error("down");
        return fake.getQuotes(symbols);
      },
      getPortfolio: async () => { log.push("portfolio"); return fake.getPortfolio(); },
      takeCandles: () => (window ? (options.candles ?? ((w) => ({ candles: full(w, [...SYMBOLS, "SPY"]), problems: [] })))(window) : null),
    });
    return { log, provider };
  }
  const NOW = et("2026-12-23 11:05");
  const kinds = (results: { kind: string; status: string }[]) => results.filter((r) => ["quotes", "portfolio", "candles"].includes(r.kind)).map((r) => `${r.kind} ${r.status}`);

  it("asks along with the quotes, and saves the candles last", async () => {
    const { log, provider } = worker(NOW);
    const results = await tick(db, provider, NOW, new Map());
    expect(log).toEqual(["combine", "candles for TESTA,TESTB,SPY", "quotes", "portfolio"]);
    expect(kinds(results)).toEqual(["quotes ok", "portfolio ok", "candles ok"]);
    expect(results.at(-1)).toMatchObject({ kind: "candles", written: 18 });
  });

  it.each([
    ["is refused", () => ({ candles: [], problems: ["refused"] })],
    ["is nonsense", () => ({ candles: [candle("2026-12-23 10:00", { high: 1 })], problems: [] })],
    ["blows up", () => { throw new Error("boom"); }],
  ])("the prices and the account are saved when the candle request %s", async (_, answer) => {
    const { provider } = worker(NOW, { candles: answer });
    const attempts = new Map<AttemptKey, Attempt>();
    const results = await tick(db, provider, NOW, attempts);
    expect(kinds(results).slice(0, 2)).toEqual(["quotes ok", "portfolio ok"]);
    expect(results.at(-1)!.kind).toBe("candles");
    expect([await db.quote.count(), await db.portfolioSnapshot.count(), await db.intradayBar.count()]).toEqual([3, 1, 0]);
    // It isn't a failed price run, so nothing backs off.
    expect([...attempts.values()].every((a) => a.failures === 0)).toBe(true);
  });

  it("when the quotes themselves fail: no candle row, and the next try goes without them", async () => {
    const attempts = new Map<AttemptKey, Attempt>();
    const down = worker(NOW, { quotesDown: true });
    expect(kinds(await tick(db, down.provider, NOW, attempts))).toEqual(["quotes failed", "portfolio ok"]);
    const later = new Date(NOW.getTime() + 6 * MIN);
    const retry = worker(later);
    expect(kinds(await tick(db, retry.provider, later, attempts))).toEqual(["quotes ok"]);
    expect(retry.log).toEqual(["quotes"]);
    // And the one after that asks again.
    const next = new Date(later.getTime() + 15 * MIN);
    const again = worker(next);
    expect(kinds(await tick(db, again.provider, next, attempts))).toEqual(["quotes ok", "portfolio ok", "candles ok"]);
  });

  it("asks for none before the first candle, when no quotes are due, or from a provider that has none", async () => {
    const early = et("2026-12-23 09:35");
    const first = worker(early);
    expect(kinds(await tick(db, first.provider, early, new Map()))).toEqual(["quotes ok", "portfolio ok"]);
    const soon = new Date(early.getTime() + 12 * MIN); // 9:47, but the quotes are 12 minutes old
    const second = worker(soon);
    expect(kinds(await tick(db, second.provider, soon, new Map()))).toEqual([]);
    expect(second.log).toEqual([]);
    const later = new Date(early.getTime() + 20 * MIN);
    expect(kinds(await tick(db, new FakeProvider({ now: () => later }), later, new Map()))).toEqual(["quotes ok", "portfolio ok"]);
  });

  it("over a whole day: once in every price run, once after the close, then no more", async () => {
    const attempts = new Map<AttemptKey, Attempt>();
    const asked: string[] = [];
    let quoteRuns = 0;
    for (let t = et("2026-12-24 08:05").getTime(); t < et("2026-12-24 20:00").getTime(); t += 5 * MIN) {
      const now = new Date(t);
      const { log, provider } = worker(now);
      await tick(db, provider, now, attempts);
      quoteRuns += log.filter((l) => l === "quotes").length;
      if (log.some((l) => l.startsWith("candles"))) asked.push(now.toISOString().slice(11, 16));
    }
    // 9:45 to 1 PM on this short day, then one run after the close.
    expect(asked.length).toBeGreaterThanOrEqual(13);
    expect(asked.length).toBeLessThanOrEqual(15);
    expect(asked.filter((t) => t >= "18:00")).toHaveLength(1);
    expect(quoteRuns).toBeGreaterThan(asked.length);
    expect(await db.intradayBar.count()).toBe(14 * 3);
  }, 30_000);
});

describe("what Today says about them", () => {
  const NOW = et("2026-12-23 11:05");
  const run = (kind: string, status: string, minutesAgo: number, extra: object = {}) =>
    db.ingestRun.create({ data: { kind, provider: "robinhood", status, startedAt: new Date(NOW.getTime() - minutesAgo * MIN), costUsd: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, ...extra } });

  it("a good fetch adds no line to the activity, and a problem does", async () => {
    await run("quotes", "ok", 5, { written: 3 });
    await run("candles", "ok", 4, { written: 18 });
    expect((await recentActivity(db, NOW)).map((a) => a.title)).toEqual(["Quotes refreshed"]);
    await run("candles", "failed", 3, { detail: "it was refused" });
    await run("candles", "partial", 2, { written: 1, rejected: 1 });
    const [partial, failed] = await recentActivity(db, NOW);
    expect(partial).toMatchObject({ title: "15-minute candles refreshed", detail: "1 candle saved, 1 rejected" });
    expect(failed).toMatchObject({ title: "15-minute candles refresh failed", detail: "it was refused" });
  });

  it("a failed fetch doesn't make the broker look down, since the prices came through", async () => {
    await run("quotes", "ok", 5);
    await run("candles", "failed", 4, { detail: "refused" });
    expect((await health(db, NOW)).checks.find((c) => c.name === "Broker")).toMatchObject({ ok: true });
    await run("quotes", "failed", 3, { detail: "down" });
    expect((await health(db, NOW)).checks.find((c) => c.name === "Broker")).toMatchObject({ ok: false, text: "down" });
  });

  it("their row counts nothing twice: the cost is the price run's", async () => {
    await run("quotes", "ok", 5, { costUsd: 0.002, inputTokens: 10 });
    await run("candles", "ok", 4);
    expect(await loadDawnUse(db, NOW)).toMatchObject({ sevenDays: { tokens: 10, valueUsd: 0.002, uncounted: 0 }, jobs: [{ label: "Prices", percent: 100 }] });
  });
});

describe("the chart's candles", () => {
  const clock = (time: number) => new Date(time * 1000).toISOString().slice(0, 16);

  it("gives every quarter hour of the day a place, in market time, with gaps where there's no candle", async () => {
    await save("2026-12-23 09:30", { open: 10, high: 12, low: 9, close: 11, volume: 5 });
    await save("2026-12-23 10:00");
    await save("2026-12-23 10:00", { symbol: "TESTB" });
    await save("2026-12-22 15:45");
    const slots = await dayCandles(db, "TESTA", "2026-12-23", et("2026-12-23 12:00"));
    expect(slots).toHaveLength(26);
    expect([clock(slots[0].time), clock(slots[25].time)]).toEqual(["2026-12-23T09:30", "2026-12-23T15:45"]);
    expect(slots[0]).toEqual({ time: slots[0].time, open: 10, high: 12, low: 9, close: 11, volume: 5 });
    expect(slots.map((s, i) => ("open" in s ? i : -1)).filter((i) => i >= 0)).toEqual([0, 2]);
    expect(slots[1]).toEqual({ time: slots[0].time + 900 });
  });

  it.each([["2026-12-24", 14, "12:45"], ["2026-07-01", 26, "15:45"], ["2026-11-02", 26, "15:45"], ["2026-03-09", 26, "15:45"]])("%s has %i places, the last at %s", async (date, count, last) => {
    await save(`${date} 09:30`);
    await save(`${date} ${last}`);
    const slots = await dayCandles(db, "TESTA", date, et(`${date} 20:00`));
    expect(slots).toHaveLength(count);
    expect(clock(slots[0].time)).toBe(`${date}T09:30`);
    expect(clock(slots.at(-1)!.time)).toBe(`${date}T${last}`);
    expect(["open" in slots[0], "open" in slots.at(-1)!]).toEqual([true, true]);
  });

  it("is empty with no candles that day, and ignores any from later than now", async () => {
    await save("2026-12-23 11:00");
    expect(await dayCandles(db, "TESTA", "2026-12-23", et("2026-12-23 10:59"))).toEqual([]);
    expect(await dayCandles(db, "TESTA", "2026-12-22", et("2026-12-23 12:00"))).toEqual([]);
    expect(await dayCandles(db, "NOSUCH", "2026-12-23", et("2026-12-23 12:00"))).toEqual([]);
  });
});
