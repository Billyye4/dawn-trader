// Earnings results: reading them, saving them without risking the checklist's
// dates, the beat-or-miss line, and `npm run earnings`. All symbols, dates and
// figures are made up.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { researchContext, type AgentConfig } from "@/lib/agent/run";
import { parseEarningsCalendar } from "@/lib/broker/robinhood";
import { loadEarnings } from "@/lib/checklist/dry-run";
import { backfillEarnings, backfillWindows, CHECK_YEARS, checkEarningsHistory, WINDOW_DAYS } from "@/lib/earnings-history";
import { formatCheckRow, formatWindow, USAGE } from "@/lib/earnings-text";
import { describeReport, earningsOutcome, lastReports } from "@/lib/earnings";
import { addDays, etDate } from "@/lib/et-date";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { EARNINGS_BACK_DAYS, ingestEarnings, ingestEarningsHistory } from "@/lib/ingest/ingest";
import type { EarningsCalendar, MarketDataProvider } from "@/lib/ingest/types";
import { LEARN_V2, TEST_V2, UNIVERSE_V2 } from "@/lib/research/universe";
import { runScreen } from "@/lib/screen/run";
import { lastEarningsCutoff } from "@/lib/worker/schedule";
import { NOT_CONNECTED, tick } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2027-01-05T12:31:00Z"); // Tue 7:31 AM ET
const NEXT_DAY = new Date("2027-01-06T12:31:00Z");

beforeEach(async () => {
  await db.earningsEvent.deleteMany();
  await db.earningsCoverage.deleteMany();
  await db.ingestRun.deleteMany();
  await db.agentRun.deleteMany();
  await db.screenRun.deleteMany();
  await db.quote.deleteMany();
  await db.symbol.deleteMany();
});

type Ask = { symbols: string[]; from: string; through: string };
/** A provider answering each window with `answer`, recording what it was asked. */
function stub(answer: (ask: Ask) => unknown[] | Partial<EarningsCalendar>) {
  const asked: Ask[] = [];
  const provider: MarketDataProvider = {
    name: "stub",
    getDailyBars: async () => [],
    getQuotes: async () => [],
    getPortfolio: async () => { throw new Error("not used"); },
    getEarnings: async (symbols, w) => {
      const ask = { symbols, ...w };
      asked.push(ask);
      const a = answer(ask);
      return { ...w, events: [], ...(Array.isArray(a) ? { events: a as EarningsCalendar["events"] } : a) };
    },
  };
  return { provider, asked };
}
const ev = (symbol: string, reportDate: string, extra: object = {}) => ({
  symbol, reportDate, timing: "pm" as const, verified: true, fiscalYear: 2026, fiscalQuarter: 4, epsEstimate: 1.1, epsActual: null as number | null, ...extra,
});
const stored = (symbol = "AAA") => db.earningsEvent.findMany({ where: { symbol }, orderBy: { reportDate: "asc" } });
const watch = (...symbols: string[]) => db.symbol.createMany({ data: symbols.map((symbol) => ({ symbol, onWatchlist: true })) });

describe("reading results from Robinhood", () => {
  const parseEps = (eps: unknown, more: object = {}) => {
    const row = { symbol: "AAA", year: 2026, quarter: 4, eps, report: { date: "2027-01-04", timing: "am", verified: true }, ...more };
    return parseEarningsCalendar(JSON.stringify({ data: { results: [row] } })).events[0];
  };

  it("reads text and numbers, including losses and zero", () => {
    expect(parseEps({ estimate: "1.10", actual: "1.25" })).toMatchObject({ epsEstimate: 1.1, epsActual: 1.25, fiscalYear: 2026, fiscalQuarter: 4 });
    expect(parseEps({ estimate: -0.2, actual: "-0.10" })).toMatchObject({ epsEstimate: -0.2, epsActual: -0.1 });
    expect(parseEps({ estimate: "0.000000", actual: 0 })).toMatchObject({ epsEstimate: 0, epsActual: 0 });
    expect(parseEps({ estimate: " 2 ", actual: ".5" })).toMatchObject({ epsEstimate: 2, epsActual: 0.5 });
  });

  it("turns anything else into unknown and keeps the date", () => {
    for (const eps of [undefined, null, "n/a", 3, [], {}, { estimate: null, actual: "" }, { estimate: "$1.10", actual: "0x10" }, { estimate: "1e3", actual: "Infinity" }, { estimate: {}, actual: [1] }, { estimate: "1.1.1", actual: true }]) {
      expect(parseEps(eps)).toMatchObject({ reportDate: "2027-01-04", timing: "am", epsEstimate: null, epsActual: null });
    }
    expect(parseEps({}, { year: "soon", quarter: null })).toMatchObject({ reportDate: "2027-01-04", fiscalYear: null, fiscalQuarter: null });
  });

  it("never loses a date to an odd result, whatever arrives", () => {
    fc.assert(fc.property(fc.jsonValue(), fc.jsonValue(), fc.jsonValue(), (eps, year, quarter) => {
      const e = parseEps(eps, { year, quarter });
      return e.symbol === "AAA" && e.reportDate === "2027-01-04" && [e.epsEstimate, e.epsActual].every((n) => n === null || Number.isFinite(n));
    }));
  });
});

describe("saving results with the weekday calendar", () => {
  const run = (events: unknown[], now = NOW, symbols = ["AAA"]) => ingestEarnings(db, { provider: stub(() => events).provider, now, symbols });

  it("stores the result and when it was first seen", async () => {
    await run([ev("AAA", "2027-01-04", { epsActual: 1.2 })]);
    expect(await stored()).toMatchObject([{ epsEstimate: 1.1, epsActual: 1.2, fiscalYear: 2026, fiscalQuarter: 4, actualSeenAt: NOW }]);
  });

  it("fills in a result that arrives a day later, and keeps that first time afterwards", async () => {
    await run([ev("AAA", "2027-01-04")]);
    expect(await stored()).toMatchObject([{ epsActual: null, actualSeenAt: null }]);
    await run([ev("AAA", "2027-01-04", { epsActual: 1.2 })], NEXT_DAY);
    await run([ev("AAA", "2027-01-04", { epsActual: 1.21 })], new Date("2027-01-07T12:31:00Z"));
    expect(await stored()).toMatchObject([{ epsActual: 1.21, actualSeenAt: NEXT_DAY }]);
  });

  it("never replaces a known figure with unknown", async () => {
    await run([ev("AAA", "2027-01-04", { epsActual: 0 })]);
    await run([ev("AAA", "2027-01-04", { epsActual: null, epsEstimate: null, fiscalYear: null, fiscalQuarter: null })], NEXT_DAY);
    expect(await stored()).toMatchObject([{ epsActual: 0, epsEstimate: 1.1, fiscalYear: 2026, fiscalQuarter: 4, actualSeenAt: NOW }]);
  });

  it("follows a report whose date moved, by its fiscal quarter, and never mixes quarters or stocks", async () => {
    await run([ev("AAA", "2027-01-04", { epsActual: 1.2 }), ev("BBB", "2027-01-04", { epsActual: 9 })], NOW, ["AAA", "BBB"]);
    await run([ev("AAA", "2027-01-03"), ev("BBB", "2027-01-03", { fiscalQuarter: 3 })], NEXT_DAY, ["AAA", "BBB"]);
    expect(await stored()).toMatchObject([{ reportDate: "2027-01-03", epsActual: 1.2, actualSeenAt: NOW }]);
    expect(await stored("BBB")).toMatchObject([{ reportDate: "2027-01-03", epsActual: null, actualSeenAt: null }]);
  });

  it("never gives a stock another one's result, or matches two reports whose quarter is unknown", async () => {
    await run([ev("AAA", "2027-01-04", { epsActual: 1.2 })]);
    await run([ev("AAA", "2027-01-04"), ev("CCC", "2027-01-05")], NOW, ["AAA", "CCC"]); // the same fiscal quarter
    expect(await stored("CCC")).toMatchObject([{ epsActual: null, actualSeenAt: null }]);
    const unknown = { fiscalYear: null, fiscalQuarter: null };
    await run([ev("DDD", "2027-01-04", { ...unknown, epsActual: 3 })], NOW, ["DDD"]);
    await run([ev("DDD", "2027-01-05", unknown)], NOW, ["DDD"]);
    expect(await stored("DDD")).toMatchObject([{ reportDate: "2027-01-05", epsActual: null, actualSeenAt: null }]);
  });

  it("ignores a result for a report that hasn't happened, but accepts today's", async () => {
    await run([ev("AAA", "2027-01-20", { epsActual: 5 }), ev("AAA", etDate(NOW), { epsActual: 2, fiscalQuarter: 3 })]);
    expect((await stored()).map((e) => [e.reportDate, e.epsActual])).toEqual([["2027-01-05", 2], ["2027-01-20", null]]);
    // Nor can a moved report carry its old result into the future.
    await run([ev("AAA", "2027-01-20", { fiscalQuarter: 3 })], NEXT_DAY);
    expect(await stored()).toMatchObject([{ reportDate: "2027-01-20", epsActual: null, actualSeenAt: null }]);
  });

  it("still saves the date and coverage when the figures are garbage", async () => {
    const r = await run([ev("AAA", "2027-01-20", { epsEstimate: NaN, epsActual: "lots", fiscalYear: 20270, fiscalQuarter: 2.5 }), ev("BBB", "2027-01-21", { epsEstimate: 1e12 })], NOW, ["AAA", "BBB"]);
    expect(r).toMatchObject({ status: "ok", written: 2, rejected: [] });
    expect(await stored()).toMatchObject([{ reportDate: "2027-01-20", epsEstimate: null, epsActual: null, fiscalYear: null, fiscalQuarter: null }]);
    expect(await stored("BBB")).toMatchObject([{ reportDate: "2027-01-21", epsEstimate: null }]); // far too large to be real
    expect((await db.earningsCoverage.findMany()).map((c) => c.symbol)).toEqual(["AAA", "BBB"]);
  });

  it("saves rows from a provider that has no results at all", async () => {
    const r = await run([{ symbol: "AAA", reportDate: "2027-01-20", timing: null, verified: null }]);
    expect(r).toMatchObject({ status: "ok", written: 1 });
    expect(await stored()).toMatchObject([{ epsEstimate: null, epsActual: null }]);
  });
});

describe("beat or miss", () => {
  it("compares losses the right way round", () => {
    expect(earningsOutcome(1.1, 1.2)).toBe("beat");
    expect(earningsOutcome(1.1, 1.0)).toBe("missed");
    expect(earningsOutcome(-0.2, -0.1)).toBe("beat");
    expect(earningsOutcome(-0.1, -0.2)).toBe("missed");
    expect(earningsOutcome(-0.05, 0)).toBe("beat");
  });

  it("treats rounding noise as equal and a tenth of a cent as real", () => {
    expect(earningsOutcome(0.3, 0.1 + 0.2)).toBe("met");
    expect(earningsOutcome(0, 0)).toBe("met");
    expect(earningsOutcome(1.1, 1.101)).toBe("beat");
    expect(earningsOutcome(1.1, 1.099)).toBe("missed");
  });

  it("is unknown without both figures", () => {
    for (const [e, a] of [[null, 1], [1, null], [null, null], [NaN, 1], [1, Infinity]] as const) expect(earningsOutcome(e, a)).toBe("unknown");
  });

  it("writes one plain line for each case", () => {
    const r = (epsEstimate: number | null, epsActual: number | null) => describeReport({ reportDate: "2026-11-04", epsEstimate, epsActual });
    expect(r(1.1, 1.2)).toBe("Nov 4, 2026, beat ($1.20 against $1.10 expected)");
    expect(r(-0.1, -0.25)).toBe("Nov 4, 2026, missed (-$0.25 against -$0.10 expected)");
    expect(r(1.1, 1.1)).toBe("Nov 4, 2026, as expected ($1.10 against $1.10 expected)");
    expect(r(null, 1.2)).toBe("Nov 4, 2026, $1.20 a share, with no expected figure to compare");
    expect(r(1.1, null)).toBe("Nov 4, 2026, no result stored yet");
    expect(describeReport(undefined)).toBe("no result stored yet");
  });

  it("shows each stock's latest report up to the run's date, never a later one", async () => {
    await db.earningsEvent.createMany({ data: [
      { symbol: "AAA", reportDate: "2026-11-04", epsActual: 2, fetchedAt: NOW },
      { symbol: "AAA", reportDate: "2026-08-04", epsActual: 1, fetchedAt: NOW },
      { symbol: "AAA", reportDate: "2027-02-04", fetchedAt: NOW },
      { symbol: "BBB", reportDate: "2027-02-04", fetchedAt: NOW },
      { symbol: "CCC", reportDate: "2026-11-05", epsActual: 3, fetchedAt: NOW },
    ] });
    const now = await lastReports(db, ["AAA", "BBB"], "2027-01-05");
    expect([...now].map(([s, r]) => [s, r.reportDate, r.epsActual])).toEqual([["AAA", "2026-11-04", 2]]);
    expect((await lastReports(db, ["AAA"], "2026-11-03")).get("AAA")?.epsActual).toBe(1);
    expect((await lastReports(db, ["AAA"], "2026-11-04")).get("AAA")?.epsActual).toBe(2);
    expect((await lastReports(db, [], "2027-01-05")).size).toBe(0);
  });
});

describe("npm run earnings -- --backfill", () => {
  it("asks for four back-to-back windows that end where the worker's own begins", () => {
    const windows = backfillWindows(NOW);
    expect(windows).toHaveLength(4);
    expect(addDays(windows[0].through, 1)).toBe(addDays(etDate(NOW), -EARNINGS_BACK_DAYS));
    windows.forEach((w, i) => {
      expect(addDays(w.from, WINDOW_DAYS - 1)).toBe(w.through);
      if (i > 0) expect(addDays(w.through, 1)).toBe(windows[i - 1].from);
    });
    // Longer than any quarter, so every quarterly reporter's last report is inside.
    expect(addDays(windows[3].from, 120) <= windows[0].through).toBe(true);
  });

  it("saves the watchlist's reports without touching the coverage or dates the checklist reads", async () => {
    await watch("AAA", "BBB");
    await db.symbol.create({ data: { symbol: "HELD", onWatchlist: false } });
    await ingestEarnings(db, { provider: stub(() => [ev("AAA", "2027-01-20")]).provider, now: NOW, symbols: ["AAA"] });
    const before = [await db.earningsCoverage.findMany(), await loadEarnings(db, ["AAA", "BBB"])];
    const { provider, asked } = stub(({ from }) => [ev("AAA", from, { epsActual: 1.3 })]);
    const results = await backfillEarnings(db, provider, NOW);
    expect(asked.map((a) => a.symbols)).toEqual(Array(4).fill(["AAA", "BBB"]));
    expect(results.map((r) => r.result?.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect([await db.earningsCoverage.findMany(), await loadEarnings(db, ["AAA", "BBB"])]).toEqual(before);
    expect(await stored()).toHaveLength(5);
    expect((await db.ingestRun.findMany({ orderBy: { id: "asc" } })).map((r) => r.kind)).toEqual(["earnings", ...Array(4).fill("earnings-history")]);
  });

  it("changes nothing when it's run again, except newer figures", async () => {
    await watch("AAA");
    const once = stub(({ from }) => [ev("AAA", from, { epsActual: 1.3, fiscalYear: null, fiscalQuarter: null })]).provider;
    await backfillEarnings(db, once, NOW);
    const first = (await stored()).map((e) => ({ ...e, fetchedAt: null }));
    await backfillEarnings(db, once, new Date(NOW.getTime() + 60_000));
    expect((await stored()).map((e) => ({ ...e, fetchedAt: null }))).toEqual(first);
    await backfillEarnings(db, stub(({ from }) => [ev("AAA", from, { fiscalYear: null, fiscalQuarter: null })]).provider, NOW);
    expect((await stored()).map((e) => e.epsActual)).toEqual([1.3, 1.3, 1.3, 1.3]);
  });

  it("never deletes a report, even one the provider no longer lists", async () => {
    await watch("AAA");
    await db.earningsEvent.create({ data: { symbol: "AAA", reportDate: "2026-11-04", epsActual: 2, fetchedAt: NOW } });
    await backfillEarnings(db, stub(() => []).provider, NOW);
    expect(await stored()).toHaveLength(1);
  });

  it("carries on after a failed window, and stops asking when Robinhood isn't connected", async () => {
    await watch("AAA");
    let n = 0;
    const flaky = stub(() => { if (++n === 2) throw new Error("upstream error"); return []; });
    expect((await backfillEarnings(db, flaky.provider, NOW)).map((r) => r.result?.status)).toEqual(["ok", "failed", "ok", "ok"]);
    const offline = stub(() => { throw new Error(`${NOT_CONNECTED}, so the server is most likely not connected.`); });
    expect((await backfillEarnings(db, offline.provider, NOW)).map((r) => r.result?.status ?? "skipped")).toEqual(["failed", "skipped", "skipped", "skipped"]);
    expect(offline.asked).toHaveLength(1);
  });

  it("asks for the rest of a window Robinhood cut short", async () => {
    await watch("AAA");
    const [newest] = backfillWindows(NOW);
    const cut = addDays(newest.from, 9);
    const { provider, asked } = stub((a) => (a.from === newest.from ? { through: cut } : []));
    await backfillEarnings(db, provider, NOW);
    expect(asked).toHaveLength(5);
    expect(asked[1]).toMatchObject({ from: addDays(cut, 1), through: newest.through });
  });

  it("skips and counts bad rows, other symbols and dates outside the window", async () => {
    const window = { from: "2026-11-01", through: "2026-12-01" };
    const { provider } = stub(() => [ev("AAA", "2026-11-04"), ev("ZZZ", "2026-11-04"), ev("AAA", "2026-12-02"), ev("AAA", "2026-02-30"), null]);
    const r = await ingestEarningsHistory(db, { provider, now: NOW, symbols: ["AAA"], window });
    expect(r).toMatchObject({ status: "partial", written: 1, next: null });
    expect(r.rejected).toHaveLength(4);
    expect(await db.earningsEvent.count()).toBe(1);
  });

  it("fails on a window it didn't ask for, or without a calendar", async () => {
    const window = { from: "2026-11-01", through: "2026-12-01" };
    for (const wrong of [{ from: "2026-11-02" }, { through: "2026-12-02" }, { through: "2026-10-31" }, { through: "later" }]) {
      expect(await ingestEarningsHistory(db, { provider: stub(() => wrong).provider, now: NOW, symbols: ["AAA"], window })).toMatchObject({ status: "failed", next: null });
    }
    const without = { ...stub(() => []).provider, getEarnings: undefined };
    expect(await ingestEarningsHistory(db, { provider: without, now: NOW, symbols: ["AAA"], window })).toMatchObject({ status: "failed" });
  });

  it("asks for nothing with an empty watchlist", async () => {
    const { provider, asked } = stub(() => []);
    expect(await backfillEarnings(db, provider, NOW)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("doesn't count as the worker's own fetch, which still runs that morning", async () => {
    await watch("AAA");
    const early = new Date(lastEarningsCutoff(NOW).getTime() + 1_000);
    const provider = new FakeProvider({ seed: 7, now: () => NOW });
    await backfillEarnings(db, provider, early);
    await checkEarningsHistory(db, provider, early, LEARN_V2);
    expect((await tick(db, provider, NOW, new Map())).map((r) => r.kind)).toContain("earnings");
  });
});

describe("npm run earnings -- --check", () => {
  it("asks about past dates for watchlist stocks only, never a stock on the research list", async () => {
    await watch("AAA", LEARN_V2[0], TEST_V2[0]);
    const { provider, asked } = stub(() => []);
    await checkEarningsHistory(db, provider, NOW, LEARN_V2);
    const past = asked.filter((a) => a.from <= etDate(NOW)), future = asked.filter((a) => a.from > etDate(NOW));
    expect(past).toHaveLength(CHECK_YEARS + 1);
    for (const a of past) expect(a.symbols.filter((s) => UNIVERSE_V2.includes(s))).toEqual([]);
    expect(past.map((a) => a.from)).toEqual(["2026", "2025", "2024", "2023", "2022", "2021"].map((y) => `${y}-10-20`));
    expect(future).toEqual([{ symbols: [...LEARN_V2], from: "2027-01-06", through: "2027-02-05" }]);
    for (const a of asked) expect(addDays(a.from, WINDOW_DAYS - 1)).toBe(a.through);
  });

  it("starts from the last finished season", async () => {
    await watch("AAA");
    const first = async (now: string) => {
      const { provider, asked } = stub(() => []);
      await checkEarningsHistory(db, provider, new Date(now), []);
      return asked[0].from;
    };
    expect(await first("2026-11-19T17:00:00Z")).toBe("2025-10-20");
    expect(await first("2026-11-20T17:00:00Z")).toBe("2026-10-20");
  });

  it("counts, and neither saves nor prints a result, a date of a report or a symbol", async () => {
    await watch("AAA", "BBB");
    const { provider } = stub(({ from }) => from < "2024" ? { through: addDays(from, 3) } : [
      ev("AAA", addDays(from, 5), { epsActual: 7.77 }), ev("AAA", addDays(from, 6), { timing: null }), ev("BBB", addDays(from, 5), { epsEstimate: null, epsActual: 7.77 }),
    ]);
    const lines: string[] = [];
    const rows = await checkEarningsHistory(db, provider, NOW, LEARN_V2, (r) => lines.push(formatCheckRow(r)));
    expect(rows[0]).toMatchObject({ asked: 2, symbols: 2, reports: 3, withBoth: 1, withTiming: 2, cutShort: false, error: null });
    expect(lines[0]).toBe("2026 (2026-10-20 to 2026-11-19): 2 of 2 stocks reported, 3 reports, 1 with expected and actual, 2 with a time of day");
    expect(lines[3]).toBe("2023 (2023-10-20 to 2023-11-19): 0 of 2 stocks reported, 0 reports, 0 with expected and actual, 0 with a time of day, cut short");
    expect(lines.join() + JSON.stringify(rows)).not.toMatch(/7\.77|AAA|BBB/);
    expect(await db.earningsEvent.count()).toBe(0);
    expect(await db.earningsCoverage.count()).toBe(0);
    expect(new Set((await db.ingestRun.findMany()).map((r) => r.kind))).toEqual(new Set(["earnings-check"]));
  });

  it("reports a failure and goes on, but stops when Robinhood isn't connected", async () => {
    await watch("AAA");
    const failing = await checkEarningsHistory(db, stub(({ symbols }) => { if (symbols.length > 1) throw new Error("too many symbols"); return []; }).provider, NOW, LEARN_V2);
    expect(failing).toHaveLength(CHECK_YEARS + 2);
    expect(failing.at(-1)).toMatchObject({ asked: 75, error: "too many symbols" });
    expect(formatCheckRow(failing.at(-1)!)).toContain("failed, too many symbols");
    const offline = stub(() => { throw new Error(NOT_CONNECTED); });
    expect(await checkEarningsHistory(db, offline.provider, NOW, LEARN_V2)).toHaveLength(1);
  });
});

describe("what the command prints", () => {
  it("says how each window went", () => {
    const window = { from: "2026-11-01", through: "2026-12-01" };
    const base = { runId: 1, kind: "earnings-history" as const, status: "ok" as const, written: 1, rejected: [] };
    expect(formatWindow({ window, result: { ...base, costUsd: 0.0011 } })).toBe("2026-11-01 to 2026-12-01: ok, 1 report saved ($0.0011)");
    expect(formatWindow({ window, result: { ...base, status: "partial", written: 2, rejected: [{ reason: "x" }] } })).toBe("2026-11-01 to 2026-12-01: partial, 2 reports saved, 1 rejected");
    expect(formatWindow({ window, result: { ...base, status: "failed", written: 0, error: "timed out" } })).toContain("failed, 0 reports saved, timed out");
    expect(formatWindow({ window, result: null })).toContain("skipped, Robinhood isn't connected");
    expect(USAGE).toMatch(/--backfill[\s\S]*--check/);
  });
});

describe("results stay out of the agent's view", () => {
  it("freezes a run's context without any earnings figure", async () => {
    const now = new Date("2026-12-07T14:00:00Z");
    await db.symbol.createMany({ data: [{ symbol: "AAA" }, { symbol: "SPY", onWatchlist: false }] });
    const screen = await runScreen(db, { asOf: now });
    await db.screenResult.updateMany({ where: { screenRunId: screen.id }, data: { eligible: true, passed: true, indicators: { atr14: 1 } } });
    await db.quote.createMany({ data: ["AAA", "SPY"].map((symbol) => ({ symbol, ts: now, last: 100, fetchedAt: now })) });
    await db.earningsEvent.create({ data: { symbol: "AAA", reportDate: "2026-12-03", epsEstimate: 7.77, epsActual: 8.88, actualSeenAt: now, fetchedAt: now } });
    const cfg: AgentConfig = { enabled: true, databaseUrl: "file:test.db", monthlyBudgetUsd: 10, maxRunUsd: 0.5, model: "test" };
    const context = await researchContext(db, now, cfg);
    expect(context).toMatchObject({ candidates: [{ symbol: "AAA" }] });
    expect(JSON.stringify(context)).not.toMatch(/eps|earnings|7\.77|8\.88|2026-12-03/i);
  });
});

describe("the fake provider's results", () => {
  it("has beats, misses and unknowns, only for past reports, the same every time", async () => {
    const provider = () => new FakeProvider({ seed: 7, now: () => NOW });
    const window = { from: "2024-01-01", through: "2027-03-31" };
    const { events } = await provider().getEarnings(["AAA", "BBB", "CCC"], window);
    expect((await provider().getEarnings(["AAA", "BBB", "CCC"], window)).events).toEqual(events);
    for (const e of events) expect(e.epsActual === null).toBe(e.reportDate >= etDate(NOW));
    const outcomes = new Set(events.filter((e) => e.epsActual !== null).map((e) => earningsOutcome(e.epsEstimate, e.epsActual)));
    expect(outcomes).toEqual(new Set(["beat", "missed", "unknown"]));
  });
});
