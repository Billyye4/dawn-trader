// The earnings calendar: the date helpers, Robinhood's response parser, the
// provider call, ingest (what gets stored and when coverage is recorded) and
// the worker's weekday job. All symbols, dates and responses are made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { BridgeCall, bridgeRead } from "@/lib/broker/cli-bridge";
import { parseEarningsCalendar, ResponseError } from "@/lib/broker/robinhood";
import { HIDDEN_TOOLS, READ_TOOLS } from "@/lib/broker/tools";
import { addDays, etDate, isEtDate } from "@/lib/et-date";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { EARNINGS_AHEAD_DAYS, EARNINGS_BACK_DAYS, ingestEarnings } from "@/lib/ingest/ingest";
import { RobinhoodProvider } from "@/lib/ingest/robinhood-provider";
import type { EarningsCalendar, MarketDataProvider } from "@/lib/ingest/types";
import { DEFAULT_LIMITS } from "@/lib/checklist/limits";
import { tick } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

const NOW = new Date("2027-01-05T12:31:00Z"); // Tue 7:31 AM ET
const TODAY = "2027-01-05";
const FROM = "2026-12-29";
const THROUGH = "2027-01-28";

describe("ET dates", () => {
  it("reads the ET calendar date, which can differ from UTC's", () => {
    expect(etDate(NOW)).toBe(TODAY);
    expect(etDate(new Date("2027-01-06T03:00:00Z"))).toBe("2027-01-05"); // 10 PM ET
    expect(etDate(new Date("2027-01-06T05:00:00Z"))).toBe("2027-01-06"); // midnight ET
  });

  it("moves dates across months, years and leap days", () => {
    expect(addDays("2027-01-05", -7)).toBe("2026-12-29");
    expect(addDays("2027-01-05", 23)).toBe("2027-01-28");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2027-03-13", 1)).toBe("2027-03-14"); // the night clocks change in the US
    expect(addDays("2027-01-05", 0)).toBe("2027-01-05");
  });

  it("accepts only real YYYY-MM-DD dates", () => {
    expect(isEtDate("2028-02-29")).toBe(true);
    for (const bad of ["2027-02-29", "2027-02-30", "2027-13-01", "2027-1-5", "20270105", "", "2027-01-05T00:00:00Z", "soon"]) {
      expect(isEtDate(bad)).toBe(false);
    }
  });

  it("fetches enough days ahead for the longest blackout after a long weekend", () => {
    expect(EARNINGS_BACK_DAYS + EARNINGS_AHEAD_DAYS + 1).toBe(31); // one calendar call
    // Friday's fetch, read on the Tuesday after a Monday holiday, with the longest window.
    const friday = "2027-01-15";
    expect(addDays(friday, EARNINGS_AHEAD_DAYS) >= addDays("2027-01-19", 14)).toBe(true);
    expect(DEFAULT_LIMITS.earningsBlackoutDays).toBeLessThanOrEqual(14);
  });
});

describe("Robinhood earnings calendar", () => {
  const wrap = (data: unknown) => JSON.stringify({ data, guide: "advice for the model" });
  const row = (symbol: string, report: object | null) => ({ symbol, year: 2027, quarter: 1, eps: { estimate: "1.10", actual: null }, report });
  /** What `row` says besides the report. */
  const result = { fiscalYear: 2027, fiscalQuarter: 1, epsEstimate: 1.1, epsActual: null };

  it("is one of Dawn's read tools, not hidden from the bridge", () => {
    expect(READ_TOOLS).toContain("get_earnings_calendar");
    expect(HIDDEN_TOOLS).not.toContain("get_earnings_calendar");
    expect(HIDDEN_TOOLS).toContain("get_earnings_results"); // still unused
  });

  it("parses report dates, timing and verification", () => {
    const parsed = parseEarningsCalendar(wrap({ results: [
      row("aaa", { date: "2027-01-20", timing: "PM", verified: true }),
      row("BBB", { date: "2027-01-22", timing: "am", verified: false }),
      row("CCC", { date: "2027-01-25", timing: "during", verified: null }),
      row("DDD", { date: "2027-01-26T00:00:00Z" }),
    ] }));
    expect(parsed).toEqual({ nextStartDate: null, events: [
      { symbol: "AAA", reportDate: "2027-01-20", timing: "pm", verified: true, ...result },
      { symbol: "BBB", reportDate: "2027-01-22", timing: "am", verified: false, ...result },
      { symbol: "CCC", reportDate: "2027-01-25", timing: null, verified: null, ...result },
      { symbol: "DDD", reportDate: "2027-01-26", timing: null, verified: null, ...result },
    ] });
  });

  it("drops events without a date and reads where a cut-short window stopped", () => {
    const parsed = parseEarningsCalendar(wrap({ results: [row("AAA", null), row("BBB", { date: null })], next_start_date: "2027-01-20" }));
    expect(parsed).toEqual({ events: [], nextStartDate: "2027-01-20" });
  });

  it("fails loudly on an unexpected shape or an error message", () => {
    expect(() => parseEarningsCalendar(wrap({ earnings: [] }))).toThrow(ResponseError);
    expect(() => parseEarningsCalendar(wrap({ results: [{ report: { date: "2027-01-20" } }] }))).toThrow(/data\.results\.0\.symbol/);
    expect(() => parseEarningsCalendar("Rate limited, try again later")).toThrow(/not JSON/);
    expect(() => parseEarningsCalendar({ data: {} })).toThrow(/not text/);
  });

  function bridge(answer: string) {
    const calls: BridgeCall[] = [];
    const read = (async (batch: BridgeCall[]) => {
      calls.push(...batch);
      return { results: batch.map((c) => ({ ...c, response: answer })), costUsd: 0.002 };
    }) as typeof bridgeRead;
    return { calls, read };
  }

  it("asks for every symbol in one call with the exact window", async () => {
    const { calls, read } = bridge(wrap({ results: [row("AAA", { date: "2027-01-20", timing: "pm", verified: true })] }));
    const p = new RobinhoodProvider({}, () => NOW, read);
    const cal = await p.getEarnings(["AAA", "BBB"], { from: FROM, through: THROUGH });
    expect(calls).toEqual([{ tool: "get_earnings_calendar", input: { start_date: FROM, end_date: THROUGH, symbols: ["AAA", "BBB"] } }]);
    expect(cal).toEqual({ from: FROM, through: THROUGH, events: [{ symbol: "AAA", reportDate: "2027-01-20", timing: "pm", verified: true, ...result }] });
    expect(p.drainCost()).toBe(0.002);
  });

  it("ends the coverage where Robinhood cut the window short", async () => {
    const { read } = bridge(wrap({ results: [
      row("AAA", { date: "2027-01-10" }),
      row("BBB", { date: "2027-01-25" }), // past the cut: not trusted
    ], next_start_date: "2027-01-20" }));
    const cal = await new RobinhoodProvider({}, () => NOW, read).getEarnings(["AAA", "BBB"], { from: FROM, through: THROUGH });
    expect(cal.through).toBe("2027-01-19");
    expect(cal.events.map((e) => e.symbol)).toEqual(["AAA"]);
  });

  it("makes no call for no symbols", async () => {
    const { calls, read } = bridge(wrap({ results: [] }));
    expect(await new RobinhoodProvider({}, () => NOW, read).getEarnings([], { from: FROM, through: THROUGH })).toEqual({ from: FROM, through: THROUGH, events: [] });
    expect(calls).toEqual([]);
  });
});

describe("ingestEarnings", () => {
  const { db, close } = testDb();
  afterAll(close);

  beforeEach(async () => {
    await db.earningsEvent.deleteMany();
    await db.earningsCoverage.deleteMany();
    await db.ingestRun.deleteMany();
    await db.symbol.deleteMany();
  });

  /** A provider answering with these events and window, recording what it was asked. */
  function stub(events: unknown[], window?: Partial<EarningsCalendar>) {
    const asked: { symbols: string[]; window: { from: string; through: string } }[] = [];
    const provider: MarketDataProvider = {
      name: "stub",
      getDailyBars: async () => [],
      getQuotes: async () => [],
      getPortfolio: async () => { throw new Error("not used"); },
      getEarnings: async (symbols, w) => {
        asked.push({ symbols, window: w });
        return { ...w, ...window, events: events as EarningsCalendar["events"] };
      },
    };
    return { provider, asked };
  }
  const ev = (symbol: string, reportDate: string) => ({ symbol, reportDate, timing: "pm" as const, verified: true });
  const coverage = async () => Object.fromEntries((await db.earningsCoverage.findMany()).map((c) => [c.symbol, [c.fromDate, c.throughDate]]));
  const events = async () => (await db.earningsEvent.findMany({ orderBy: [{ symbol: "asc" }, { reportDate: "asc" }] })).map((e) => `${e.symbol} ${e.reportDate}`);

  it("stores reports and each symbol's coverage, a week back to 23 days ahead", async () => {
    const { provider, asked } = stub([ev("AAA", "2027-01-20"), ev("BBB", "2027-01-02")]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA", "BBB", "SPY"] });
    expect(r).toMatchObject({ kind: "earnings", status: "ok", written: 2, rejected: [] });
    expect(asked).toEqual([{ symbols: ["AAA", "BBB", "SPY"], window: { from: FROM, through: THROUGH } }]);
    expect(await events()).toEqual(["AAA 2027-01-20", "BBB 2027-01-02"]);
    expect(await coverage()).toEqual({ AAA: [FROM, THROUGH], BBB: [FROM, THROUGH], SPY: [FROM, THROUGH] }); // SPY: covered, no report
    const stored = await db.earningsCoverage.findUnique({ where: { symbol: "SPY" } });
    expect(stored?.fetchedAt).toEqual(NOW);
  });

  it("saves a report listed twice once, keeping the later row", async () => {
    const { provider } = stub([
      { ...ev("AAA", "2027-01-20"), timing: null, verified: false },
      ev("AAA", "2027-01-20"),
    ]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA"] });
    expect(r).toMatchObject({ status: "ok", written: 1, rejected: [] });
    expect(await db.earningsEvent.findMany({ select: { symbol: true, reportDate: true, timing: true, verified: true } }))
      .toEqual([{ symbol: "AAA", reportDate: "2027-01-20", timing: "pm", verified: true }]);
  });

  it("replaces reports inside the window, so a moved date doesn't linger, and keeps older ones", async () => {
    await db.earningsEvent.createMany({ data: [
      { symbol: "AAA", reportDate: "2026-10-20", fetchedAt: NOW }, // last quarter, outside the window
      { symbol: "AAA", reportDate: "2027-01-14", fetchedAt: NOW }, // the old date, since moved
      { symbol: "BBB", reportDate: "2027-01-15", fetchedAt: NOW }, // not asked about this time
    ] });
    const { provider } = stub([ev("AAA", "2027-01-21")]);
    await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA"] });
    expect(await events()).toEqual(["AAA 2026-10-20", "AAA 2027-01-21", "BBB 2027-01-15"]);
  });

  it("keeps a symbol's old coverage when any of its rows is bad, and updates the others", async () => {
    await db.earningsCoverage.create({ data: { symbol: "AAA", fromDate: "2026-12-20", throughDate: "2027-01-19", fetchedAt: new Date("2026-12-28T12:31:00Z") } });
    await db.earningsEvent.create({ data: { symbol: "AAA", reportDate: "2027-01-14", fetchedAt: NOW } });
    const { provider } = stub([ev("AAA", "2027-02-30"), ev("AAA", "2027-01-21"), ev("BBB", "2027-01-22")]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA", "BBB"] });
    expect(r.status).toBe("partial");
    expect(r.rejected).toEqual([{ symbol: "AAA", reason: expect.stringContaining("date") }]);
    expect(await coverage()).toEqual({ AAA: ["2026-12-20", "2027-01-19"], BBB: [FROM, THROUGH] });
    expect(await events()).toEqual(["AAA 2027-01-14", "BBB 2027-01-22"]); // AAA untouched
  });

  it("rejects a report outside the window and leaves that symbol uncovered", async () => {
    const { provider } = stub([ev("AAA", "2027-03-01"), ev("BBB", "2026-12-01")]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA", "BBB", "CCC"] });
    expect(r.rejected.map((x) => x.symbol)).toEqual(["AAA", "BBB"]);
    expect(Object.keys(await coverage())).toEqual(["CCC"]);
  });

  it("ignores symbols it didn't ask for, without touching the others' coverage", async () => {
    const { provider } = stub([ev("ZZZ", "2027-01-20")]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA"] });
    expect(r.rejected).toEqual([{ symbol: "ZZZ", reason: "symbol was not requested" }]);
    expect(await events()).toEqual([]);
    expect(Object.keys(await coverage())).toEqual(["AAA"]);
  });

  it("records no coverage at all when a bad row has no usable symbol", async () => {
    const { provider } = stub([{ symbol: 42, reportDate: "2027-01-20", timing: null, verified: null }, ev("AAA", "2027-01-20")]);
    const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA", "BBB"] });
    expect(r.status).toBe("partial");
    expect(await coverage()).toEqual({});
    expect(await events()).toEqual([]);
  });

  it("records the shorter coverage a provider returned", async () => {
    const { provider } = stub([ev("AAA", "2027-01-10")], { through: "2027-01-19" });
    await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA"] });
    expect(await coverage()).toEqual({ AAA: [FROM, "2027-01-19"] });
  });

  it("fails the run on a window it didn't ask for", async () => {
    for (const window of [{ from: "2026-12-30" }, { through: "2027-01-29" }, { through: "2026-12-28" }, { through: "later" }]) {
      const { provider } = stub([], window);
      const r = await ingestEarnings(db, { provider, now: NOW, symbols: ["AAA"] });
      expect(r).toMatchObject({ status: "failed", error: expect.stringContaining("different window") });
    }
    expect(await coverage()).toEqual({});
  });

  it("fails the run when the provider has no earnings calendar or the call fails", async () => {
    const without: MarketDataProvider = { ...stub([]).provider, getEarnings: undefined };
    expect(await ingestEarnings(db, { provider: without, now: NOW, symbols: ["AAA"] })).toMatchObject({ status: "failed", error: expect.stringContaining("no earnings calendar") });
    const broken = { ...stub([]).provider, getEarnings: async () => { throw new Error("Robinhood said no"); } };
    expect(await ingestEarnings(db, { provider: broken, now: NOW, symbols: ["AAA"] })).toMatchObject({ status: "failed", error: "Robinhood said no" });
    expect(await coverage()).toEqual({});
    expect(await db.ingestRun.count({ where: { kind: "earnings", status: "failed" } })).toBe(2);
  });

  it("does nothing for an empty watchlist", async () => {
    const { provider, asked } = stub([]);
    expect(await ingestEarnings(db, { provider, now: NOW })).toMatchObject({ status: "ok", written: 0 });
    expect(asked).toEqual([]);
  });

  it("gets made-up quarterly dates from the fake provider, and none for SPY", async () => {
    const r = await ingestEarnings(db, { provider: new FakeProvider({ seed: 7 }), now: NOW, symbols: ["AAA", "SPY"] });
    expect(r.status).toBe("ok");
    const dates = await db.earningsEvent.findMany({ where: { symbol: "AAA" } });
    expect(dates.length).toBeLessThanOrEqual(1); // quarterly, inside a 31-day window
    expect(await db.earningsEvent.count({ where: { symbol: "SPY" } })).toBe(0);
    // Over a year, each symbol reports four times.
    const year = await new FakeProvider({ seed: 7 }).getEarnings(["AAA"], { from: "2027-01-01", through: "2027-12-31" });
    expect(year.events.length).toBe(4);
  });

  it("runs from the worker on weekday mornings, for the watchlist and held symbols", async () => {
    await db.symbol.create({ data: { symbol: "WATCH", onWatchlist: true } });
    // The fake portfolio holds FAKE and DEMO, off the watchlist.
    const provider = new FakeProvider({ seed: 7, now: () => NOW });
    const attempts = new Map();
    await tick(db, provider, NOW, attempts);
    expect(Object.keys(await coverage()).sort()).toEqual(["DEMO", "FAKE", "SPY", "WATCH"]);
    const run = await db.ingestRun.findFirst({ where: { kind: "earnings" } });
    expect(run?.status).toBe("ok");
    // Not again the same day.
    const later = new Date(NOW.getTime() + 3 * 3_600_000);
    const results = await tick(db, new FakeProvider({ seed: 7, now: () => later }), later, attempts);
    expect(results.map((r) => r.kind)).not.toContain("earnings");
  });
});
