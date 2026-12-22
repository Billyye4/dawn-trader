// The earnings-v1 test: when a result counts, the three rules, how they're
// judged, and the research stocks' own earnings fetch. All prices, dates and
// figures are made up.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { groupActivity } from "@/lib/dashboard/today";
import type { PriceBar } from "@/lib/indicators";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import type { EarningsCalendar, MarketDataProvider } from "@/lib/ingest/types";
import { runDesign } from "@/lib/research/design";
import { fetchResearchEarnings, LEARN_GROUP, loadReports, missingWindows, windowsToFetch } from "@/lib/research/earnings-fetch";
import {
  EARNINGS_LOOKBACK, EARNINGS_RULES, EARNINGS_V1, earningsSignals, reactionIndex, runEarningsDesign, withMinimum, type Report,
} from "@/lib/research/earnings-v1";
import { formatEarningsDesign } from "@/lib/research/format-earnings";
import { choose, measure, SHIFT_MARGIN, type Measured } from "@/lib/research/shifted";
import { byDate } from "@/lib/research/stats";
import { LEARN_V2, TEST_V2 } from "@/lib/research/universe";
import { screen } from "@/lib/screen/rules";
import { NOT_CONNECTED } from "@/lib/worker/tick";
import { walk } from "./helpers/bars";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => {
  await db.researchEarnings.deleteMany();
  await db.researchEarningsWindow.deleteMany();
  await db.earningsEvent.deleteMany();
  await db.earningsCoverage.deleteMany();
  await db.ingestRun.deleteMany();
});

const START = "2022-01-03"; // a Monday
const day = (b: PriceBar) => b.ts.toISOString().slice(0, 10);
const report = (reportDate: string, extra: Partial<Report> = {}): Report => ({ reportDate, timing: "am", epsEstimate: 1, epsActual: 1.1, ...extra });
const miss = { epsActual: 0.9 }, unknown = { epsActual: null };

describe("when a result first counts", () => {
  const dates = ["2024-03-26", "2024-03-27", "2024-03-28", "2024-04-01", "2024-04-02"]; // Friday the 29th was a holiday

  it("is the same day before the open, and the next session after the close or with no time stated", () => {
    expect(reactionIndex(dates, report("2024-03-27", { timing: "am" }))).toBe(1);
    expect(reactionIndex(dates, report("2024-03-27", { timing: "pm" }))).toBe(2);
    expect(reactionIndex(dates, report("2024-03-27", { timing: null }))).toBe(2);
    expect(reactionIndex(dates, report("2024-03-27", { timing: "noon" }))).toBe(2);
  });

  it("skips holidays and weekends", () => {
    expect(reactionIndex(dates, report("2024-03-28", { timing: "pm" }))).toBe(3);
    for (const timing of ["am", "pm", null]) expect(reactionIndex(dates, report("2024-03-29", { timing }))).toBe(3);
    for (const timing of ["am", "pm", null]) expect(reactionIndex(dates, report("2024-03-31", { timing }))).toBe(3);
  });

  it("is unknown before the prices start, on their first day, and after they end", () => {
    expect(reactionIndex(dates, report("2024-01-05"))).toBeNull();
    expect(reactionIndex(dates, report("2024-03-26"))).toBeNull();
    expect(reactionIndex(dates, report("2024-03-26", { timing: "pm" }))).toBe(1);
    expect(reactionIndex(dates, report("2024-04-02", { timing: "pm" }))).toBeNull();
    expect(reactionIndex(dates, report("2024-04-03"))).toBeNull();
    expect(reactionIndex([], report("2024-04-03"))).toBeNull();
  });
});

describe("the three rules", () => {
  const bars = walk(5, 300, START), spyBars = walk(6, 300, START, 0.01), spy = byDate(spyBars);
  const at = (i: number) => day(bars[i]);
  const signals = (reports: Report[], b = bars) => earningsSignals(b, spy, reports);
  const firing = (id: "beat" | "beat-rise" | "trend-beat", reports: Report[], b = bars) =>
    signals(reports, b).flatMap((s, i) => (s?.rules[id] ? [i] : []));

  it("have fixed names, exits and pass marks", () => {
    expect(EARNINGS_RULES.map((r) => [r.id, r.exits])).toEqual([
      ["beat", { stopAtr: 3, targetAtr: 6, maxBars: 60, sameDayStopPct: 200 }],
      ["beat-rise", { stopAtr: 3, targetAtr: 6, maxBars: 60, sameDayStopPct: 200 }],
      ["trend-beat", { stopAtr: 2, targetAtr: 3, maxBars: 20, sameDayStopPct: 200 }],
    ]);
    expect(EARNINGS_V1).toMatchObject({ from: "2021-12-20", through: "2026-12-18", recentSessions: 60, repetitions: 1000, minTrades: 200, costBps: 20 });
    expect(EARNINGS_V1.baselineQuantile).toBeCloseTo(0.98333, 5);
    expect(EARNINGS_LOOKBACK).toBe(61);
    expect(SHIFT_MARGIN).toBe(0.1);
  });

  it("beat fires once, on the first session that could react", () => {
    expect(firing("beat", [report(at(100))])).toEqual([100]);
    expect(firing("beat", [report(at(100), { timing: "pm" })])).toEqual([101]);
    expect(firing("beat", [report(at(100), { timing: null })])).toEqual([101]);
  });

  it("only a beat fires: not a miss, an equal figure or a missing one", () => {
    for (const extra of [miss, { epsActual: 1 }, unknown, { epsEstimate: null }]) {
      for (const id of ["beat", "beat-rise", "trend-beat"] as const) expect(firing(id, [report(at(100), extra)])).toEqual([]);
    }
    expect(firing("beat", [report(at(100), { epsEstimate: -0.2, epsActual: -0.1 })])).toEqual([100]); // a smaller loss than expected
  });

  it("beat-rise also needs the stock to beat SPY that session, and equal isn't enough", () => {
    for (let i = 61; i < 120; i++) {
      const rose = bars[i].close / bars[i - 1].close > spyBars[i].close / spyBars[i - 1].close;
      expect(firing("beat-rise", [report(at(i))])).toEqual(rose ? [i] : []);
    }
    expect(earningsSignals(bars, byDate(bars), [report(at(100))])[100]!.rules).toMatchObject({ "beat": true, "beat-rise": false });
  });

  it("trend-beat is today's screen, for 60 sessions after a beat", () => {
    const passing = bars.flatMap((_, i) => (i >= EARNINGS_LOOKBACK && screen(bars.slice(0, i + 1)).passed ? [i] : []));
    const from = passing[Math.floor(passing.length / 3)];
    expect(firing("trend-beat", [report(at(from))])).toEqual(passing.filter((i) => i >= from && i <= from + 60));
    expect(firing("trend-beat", [report(at(from - 60))])).toContain(from); // the 60th session after counts
    expect(firing("trend-beat", [report(at(from - 61))])).not.toContain(from); // the 61st doesn't
  });

  it("trend-beat goes by the latest report, and an unknown one isn't a beat", () => {
    const all = firing("trend-beat", [report(at(100))]);
    const later = all.at(-1)!;
    for (const extra of [miss, unknown]) {
      expect(firing("trend-beat", [report(at(100)), report(at(later), extra)])).toEqual(all.filter((i) => i < later));
      expect(firing("trend-beat", [report(at(later), extra), report(at(100))])).toEqual(all.filter((i) => i < later)); // in any order
    }
    // Two results reaching the same session: the later report decides.
    expect(firing("beat", [report(at(99), { timing: "pm" }), report(at(100), miss)])).toEqual([]);
    expect(firing("beat", [report(at(99), { timing: "pm", ...miss }), report(at(100))])).toEqual([100]);
  });

  it("have no signal without enough bars, without SPY, or when the price never moves", () => {
    const s = signals([]);
    expect(s.slice(0, 61).every((x) => x === null)).toBe(true);
    expect(s.slice(61).every((x) => x !== null)).toBe(true);
    expect(firing("beat", [report(at(60))])).toEqual([]);
    expect(firing("beat", [report(at(61))])).toEqual([61]);
    for (const gone of [100, 99]) {
      expect(earningsSignals(bars, byDate(spyBars.filter((_, i) => i !== gone)), [report(at(100))])[100]).toBeNull();
    }
    const flat = bars.map((b) => ({ ...b, open: 100, high: 100, low: 100, close: 100 }));
    expect(signals([report(at(100))], flat).every((x) => x === null)).toBe(true);
  });

  it("never peek: later prices and reports not out yet change no earlier signal (property)", () => {
    fc.assert(fc.property(fc.integer({ min: 70, max: 290 }), fc.constantFrom("am", "pm", null), fc.boolean(), (cut, timing, beat) => {
      const early = [report(at(65)), report(at(cut - 5), miss)];
      const wild = bars.map((b, i) => (i < cut ? b : { ...b, open: b.open * 3, high: b.high * 3, low: b.low * 3, close: b.close * 3 }));
      // Out after the close of the last session kept (or later), so it can't matter before `cut`.
      const late = report(at(timing === "am" ? cut : cut - 1), { timing, ...(beat ? {} : miss) });
      expect(signals([...early, late], wild).slice(0, cut)).toEqual(signals(early).slice(0, cut));
    }), { numRuns: 40 });
  });
});

describe("judging the rules", () => {
  /** `count` stocks with a report every 63 sessions, all in the same weeks. */
  const market = (count: number, bars = 700, beats: (k: number, q: number) => boolean = (k, q) => (k + q) % 3 !== 0) => {
    const series = LEARN_V2.slice(0, count).map((symbol, k) => ({ symbol, bars: walk(k + 1, bars, START, 0.03, 0.0003) }));
    const reports = new Map(series.map((s, k) => [s.symbol, s.bars.flatMap((b, i) => (i % 63 === 20 + (k % 10) ? [report(day(b), beats(k, Math.floor(i / 63)) ? {} : miss)] : []))]));
    return { series, reports };
  };
  const spy = walk(900, 700, START, 0.012, 0.0003);
  const { series, reports } = market(5);
  const run = runEarningsDesign(series, spy, reports, 30);

  it("refuses test stocks, unknown symbols, duplicates and missing prices", () => {
    const other = { symbol: TEST_V2[0], bars: walk(9, 700, START) };
    expect(() => runEarningsDesign([...series, other], spy, reports, 5)).toThrow(/Not in the learn group: AVGO/);
    expect(() => runEarningsDesign(series, spy, new Map([...reports, [TEST_V2[1], [report("2023-02-01")]]]), 5)).toThrow(/Not in the learn group/);
    expect(() => runEarningsDesign([series[0], series[0]], spy, reports, 5)).toThrow(/twice/);
    expect(() => runEarningsDesign([...series, { symbol: LEARN_V2[20], bars: [] }], spy, reports, 5)).toThrow(/No stored prices for/);
    for (const n of [0, 1.5, NaN]) expect(() => runEarningsDesign(series, spy, reports, n)).toThrow(/Repetitions/);
  });

  it("gives the same report every time, in any order", () => {
    expect(JSON.stringify(runEarningsDesign([...series].reverse(), spy, new Map([...reports].reverse()), 30))).toBe(JSON.stringify(run));
  });

  it("uses nothing outside its fixed dates", () => {
    const bars = walk(3, 1700, "2021-01-04"), bench = walk(4, 1700, "2021-01-04", 0.012);
    const inside = (b: PriceBar[]) => b.filter((x) => day(x) >= EARNINGS_V1.from && day(x) <= EARNINGS_V1.through);
    expect(inside(bars).length).toBeLessThan(bars.length - 200);
    const rs = bars.filter((_, i) => i % 63 === 10).map((b) => report(day(b)));
    const symbol = LEARN_V2[0];
    const full = runEarningsDesign([{ symbol, bars }], bench, new Map([[symbol, rs]]), 5);
    expect([full.firstBar, full.lastBar]).toEqual([EARNINGS_V1.from, EARNINGS_V1.through]);
    const kept = rs.filter((r) => r.reportDate >= EARNINGS_V1.from && r.reportDate <= EARNINGS_V1.through);
    expect(full).toEqual(runEarningsDesign([{ symbol, bars: inside(bars) }], inside(bench), new Map([[symbol, kept]]), 5));
  });

  it("measures each rule on its own signals", () => {
    const signals = series.flatMap(({ symbol, bars }) => earningsSignals(bars, byDate(spy), reports.get(symbol)!)).filter((s) => s !== null);
    const rates = EARNINGS_RULES.map(({ id }) => signals.filter((s) => s.rules[id]).length / signals.length);
    expect(new Set(rates).size).toBe(3);
    run.rules.forEach((r, i) => expect(r.signalRate).toBeCloseTo(rates[i], 12));
  });

  it("shifts all stocks together unless told otherwise", () => {
    expect(run).toEqual(runEarningsDesign(series, spy, reports, 30, "together"));
    expect(run).not.toEqual(runEarningsDesign(series, spy, reports, 30, "each"));
  });

  it("counts a report from before its dates as no report", () => {
    const symbol = LEARN_V2[0];
    const r = runEarningsDesign([{ symbol, bars: walk(1, 200, START) }], spy, new Map([[symbol, [report("2021-12-17")]]]), 5);
    expect(r.symbols).toMatchObject({ used: [], noReports: [symbol] });
  });

  it("counts the reports and lists the stocks it leaves out", () => {
    const [a, b, c] = LEARN_V2, bars = walk(1, 200, START), d = (i: number) => day(bars[i]);
    const r = runEarningsDesign(
      [{ symbol: a, bars }, { symbol: b, bars: walk(2, 61, START) }, { symbol: c, bars: walk(3, 200, START) }], spy,
      new Map([[a, [report(d(20)), report(d(80), miss), report(d(120), { epsActual: 1 }), report(d(150), { timing: null, ...unknown }), report("2024-06-03")]]]), 5,
    );
    expect(r.reports).toEqual({ beat: 1, missed: 1, met: 1, unknown: 1, noTime: 1 }); // the last one is after the prices end
    expect(r.symbols).toEqual({ used: [a], skipped: [{ symbol: b, bars: 61 }], noReports: [c] });
    const text = formatEarningsDesign(r, 2);
    expect(text).toContain(`left out (61 bars or fewer): ${b} 61`);
    expect(text).toContain(`left out (no reports): ${c}`);
    expect(text).toContain("Reports: 4 (1 beat, 1 missed, 1 as expected, 1 without both figures); 1 without a time of day; 2 bad rows left out");
  });

  it("gives no verdict under 200 closed trades, however good the numbers", () => {
    const m = (n: number, qualifies = true) => ({ id: "beat", rule: { n }, qualifies, lead: 5 }) as Measured;
    expect(withMinimum(m(199))).toMatchObject({ enough: false, qualifies: false });
    expect(withMinimum(m(200))).toMatchObject({ enough: true, qualifies: true });
    expect(withMinimum(m(200, false))).toMatchObject({ enough: true, qualifies: false });
    expect(choose([withMinimum(m(199))])).toBeNull();
    expect(run.rules[0].rule.n).toBeLessThan(200);
    expect(run.chosen).toBeNull();
    expect(formatEarningsDesign(run)).toContain("NO VERDICT: fewer than 200 closed trades");
  });

  it("finds a planted effect after a beat", () => {
    const { series: s, reports: r } = market(40);
    const lifted = s.map(({ symbol, bars }) => {
      let scale = 1, left = 0;
      return { symbol, bars: bars.map((b) => {
        if (left-- > 0) scale *= 1.003;
        const hit = r.get(symbol)!.find((x) => x.reportDate === day(b));
        if (hit) left = hit.epsActual! > 1 ? 40 : 0;
        return { ...b, open: b.open * scale, high: b.high * scale, low: b.low * scale, close: b.close * scale };
      }) };
    });
    const found = runEarningsDesign(lifted, spy, r, 60);
    expect(found.rules[0]).toMatchObject({ id: "beat", enough: true, qualifies: true });
    expect(found.chosen).not.toBeNull();
    expect(formatEarningsDesign(found)).toMatch(/Chosen: (beat|beat-rise|trend-beat)\. Next: freeze it/);
    // The same market with the effect removed.
    expect(runEarningsDesign(s, spy, r, 60).chosen).toBeNull();
  });

  it("prints every rule, never undefined or NaN, even with nothing to measure", () => {
    for (const r of [run, runEarningsDesign([], spy, new Map(), 3)]) {
      const text = formatEarningsDesign(r);
      for (const { id } of EARNINGS_RULES) expect(text).toContain(`\n${id}\n`);
      expect(text).toContain("Chosen: NONE");
      expect(text).not.toMatch(/undefined|NaN/);
    }
  });
});

describe("shifting every stock together", () => {
  // Two identical stocks that signal on the same day. Moved together they stay in step.
  const bars = walk(11, 400, START, 0.04), spyDates = byDate(walk(12, 400, START, 0.01));
  const days = bars.map((_, i) => (i < 100 ? null : { atr: 2, fires: i === 200 }));
  const go = (stocks: number, shift: "each" | "together", repetitions = 60) => measure({
    id: "x", exits: { stopAtr: 2, targetAtr: 3, maxBars: 10, sameDayStopPct: null }, spyDates, repetitions, quantile: 0.9, costBps: 20, shift,
    stocks: Array.from({ length: stocks }, () => ({ bars, days })),
  });

  it("keeps stocks in step, so one lucky date isn't averaged away", () => {
    expect(go(2, "together").shifted.spread).toBeCloseTo(go(1, "together").shifted.spread!, 10);
    expect(go(2, "each").shifted.spread!).toBeLessThan(go(1, "each").shifted.spread! * 0.9);
  });

  it("never moves signals by less than a tenth of their days, either way", () => {
    // Only days within 29 of the real signal are worth anything, and those can't be reached.
    const worth = bars.map((b, i) => ({ ...b, open: 100, high: Math.abs(i - 200) < 25 ? 200 : 100, low: 100, close: 100 }));
    const flat = new Map(bars.map((b) => [day(b), { ...b, open: 100, close: 100 }]));
    const best = (shift: "each" | "together") => measure({
      id: "x", exits: { stopAtr: 2, targetAtr: 3, maxBars: 2, sameDayStopPct: null }, spyDates: flat, repetitions: 400, quantile: 1, costBps: 0, shift,
      stocks: [{ bars: worth, days }],
    }).shifted.cut!;
    expect(best("each")).toBeGreaterThan(0);
    expect(best("together")).toBe(0);
  });

  it("leaves trend-v2's published method exactly as it was", () => {
    // Recorded before the measuring code moved out of design.ts.
    const r = runDesign(LEARN_V2.slice(0, 4).map((symbol, i) => ({ symbol, bars: walk(i + 1, 900, "2022-01-03") })), walk(900, 900, "2022-01-03", 0.015), 40);
    const rounded = JSON.stringify(r, (_, v) => (typeof v === "number" ? Number(v.toFixed(9)) : v));
    expect(createHash("sha256").update(rounded).digest("hex")).toBe("9463d6cbe1823c10f0757cc47d8e0d13e62b43ecf0eda7ba7ac383ea71e0147d");
  });
});

describe("fetching the research results", () => {
  const NOW = new Date("2026-12-22T19:00:00Z"), clock = () => NOW;
  type Ask = { symbols: string[]; from: string; through: string };
  function stub(answer: (ask: Ask, call: number) => unknown[] | Partial<EarningsCalendar>) {
    const asked: Ask[] = [];
    const provider: MarketDataProvider = {
      name: "stub", getDailyBars: async () => [], getQuotes: async () => [], getPortfolio: async () => { throw new Error("not used"); },
      getEarnings: async (symbols, w) => {
        const ask = { symbols, ...w };
        asked.push(ask);
        const a = answer(ask, asked.length);
        return { ...w, events: [], ...(Array.isArray(a) ? { events: a as EarningsCalendar["events"] } : a) };
      },
    };
    return { provider, asked };
  }
  const ev = (symbol: string, reportDate: string, extra: object = {}) =>
    ({ symbol, reportDate, timing: "pm", verified: true, fiscalYear: 2022, fiscalQuarter: 1, epsEstimate: 1, epsActual: 1.1, ...extra });
  const A = LEARN_V2[0], T = TEST_V2[0];

  it("splits the test's dates into 59 windows with no gap or overlap", () => {
    const all = missingWindows([]);
    expect(all).toHaveLength(59);
    expect([all[0].from, all.at(-1)!.through]).toEqual([EARNINGS_V1.from, EARNINGS_V1.through]);
    expect(missingWindows(all)).toEqual([]);
  });

  it("asks for exactly the days not stored yet (property)", () => {
    const span = { from: "2024-01-01", through: "2024-06-30" };
    const date = (n: number) => new Date(Date.UTC(2023, 11, 1) + n * 86_400_000).toISOString().slice(0, 10);
    const daysOf = (w: { from: string; through: string }) => { const out: string[] = []; for (let n = 0; n < 300; n++) if (date(n) >= w.from && date(n) <= w.through) out.push(date(n)); return out; };
    fc.assert(fc.property(fc.array(fc.tuple(fc.nat(260), fc.nat(40)), { maxLength: 6 }), (xs) => {
      const done = xs.map(([a, n]) => ({ from: date(a), through: date(a + n) }));
      const missing = missingWindows(done, span);
      const have = new Set(done.flatMap(daysOf));
      expect(missing.flatMap(daysOf)).toEqual(daysOf(span).filter((d) => !have.has(d)));
      for (const w of missing) expect(daysOf(w).length).toBeLessThanOrEqual(31);
    }));
  });

  it("asks only about the learn group, saves results, and has nothing left to do", async () => {
    const { provider, asked } = stub((a) => (a.from === EARNINGS_V1.from ? [ev(A, "2022-01-10")] : []));
    const out = await fetchResearchEarnings(db, provider, clock);
    expect(out).toHaveLength(59);
    for (const a of asked) expect(a.symbols).toEqual([...LEARN_V2]);
    expect(await db.researchEarnings.findMany()).toMatchObject([{ symbol: A, reportDate: "2022-01-10", timing: "pm", epsEstimate: 1, epsActual: 1.1, fiscalQuarter: 1 }]);
    expect(await windowsToFetch(db)).toEqual([]);
    expect(await fetchResearchEarnings(db, provider, clock)).toEqual([]);
    expect(asked).toHaveLength(59);
    expect((await loadReports(db)).reports).toEqual(new Map([[A, [{ reportDate: "2022-01-10", timing: "pm", epsEstimate: 1, epsActual: 1.1 }]]]));
  });

  it("keeps going after a failure, and a rerun asks only for what's missing", async () => {
    const { provider } = stub((_, call) => { if (call === 3) throw new Error("upstream error"); return []; });
    const out = await fetchResearchEarnings(db, provider, clock);
    expect(out.filter((w) => w.result!.status === "failed").map((w) => w.window)).toEqual([missingWindows([])[2]]);
    await expect(loadReports(db)).rejects.toThrow(/1 window of earnings results still missing.*research:earnings-fetch/);
    const again = stub(() => []);
    await fetchResearchEarnings(db, again.provider, clock);
    expect(again.asked.map(({ from, through }) => ({ from, through }))).toEqual([missingWindows([])[2]]);
    expect((await loadReports(db)).reports.size).toBe(0);
  });

  it("stops asking when Robinhood isn't connected", async () => {
    const { provider, asked } = stub(() => { throw new Error(`${NOT_CONNECTED}.`); });
    const out = await fetchResearchEarnings(db, provider, clock);
    expect(asked).toHaveLength(1);
    expect(out).toHaveLength(59);
    expect(out.slice(1).every((w) => w.result === null)).toBe(true);
    await expect(loadReports(db)).rejects.toThrow(/59 windows/);
  });

  it("asks for the rest when an answer is cut short", async () => {
    const { provider, asked } = stub((a) => (a.from === EARNINGS_V1.from ? { through: "2021-12-31", events: [] } : []));
    await fetchResearchEarnings(db, provider, clock);
    expect(asked).toHaveLength(60);
    expect(asked[1]).toMatchObject({ from: "2022-01-01", through: missingWindows([])[0].through });
    expect(await windowsToFetch(db)).toEqual([]);
  });

  it("doesn't count the rest of a cut-short window as stored when asking for it fails", async () => {
    const { provider } = stub((a, call) => {
      if (call === 1) return { through: "2021-12-31", events: [] };
      if (a.from === "2022-01-01") throw new Error("upstream error");
      return [];
    });
    await fetchResearchEarnings(db, provider, clock);
    expect(await windowsToFetch(db)).toEqual([{ from: "2022-01-01", through: missingWindows([])[0].through }]);
    await expect(loadReports(db)).rejects.toThrow(/still missing/);
  });

  it("replaces only the learn group's reports in a window", async () => {
    await db.researchEarnings.createMany({ data: [A, T].map((symbol) => ({ symbol, reportDate: "2022-01-11", fetchedAt: NOW })) });
    await fetchResearchEarnings(db, stub((a) => (a.from === EARNINGS_V1.from ? [ev(A, "2022-01-10")] : [])).provider, clock);
    expect((await db.researchEarnings.findMany({ orderBy: { symbol: "asc" } })).map((r) => `${r.symbol} ${r.reportDate}`).sort())
      .toEqual([`${A} 2022-01-10`, `${T} 2022-01-11`].sort());
  });

  it("leaves out bad rows, test stocks and dates outside the window, and says how many", async () => {
    const { provider } = stub((a) => (a.from === EARNINGS_V1.from ? [ev(A, "2022-01-10"), ev(T, "2022-01-10"), ev(A, "2023-05-01"), ev(A, "soon"), null] : []));
    const [first] = await fetchResearchEarnings(db, provider, clock);
    expect(first.result).toMatchObject({ status: "partial", written: 1 });
    expect(await db.researchEarnings.count()).toBe(1);
    expect((await loadReports(db)).rejected).toBe(4);
  });

  it("refuses an answer for other dates and stores nothing from it", async () => {
    const { provider } = stub((a) => ({ from: "2020-01-01", through: a.through, events: [ev(A, "2022-01-10")] as never }));
    const out = await fetchResearchEarnings(db, provider, clock);
    expect(out.every((w) => w.result!.status === "failed")).toBe(true);
    expect([await db.researchEarnings.count(), await db.researchEarningsWindow.count()]).toEqual([0, 0]);
  });

  it("never loads another group's reports or counts its windows", async () => {
    await db.researchEarningsWindow.create({ data: { group: "other", fromDate: EARNINGS_V1.from, throughDate: EARNINGS_V1.through, rejected: 0, fetchedAt: NOW } });
    expect(await windowsToFetch(db)).toHaveLength(59);
    await db.researchEarningsWindow.create({ data: { group: LEARN_GROUP, fromDate: EARNINGS_V1.from, throughDate: EARNINGS_V1.through, rejected: 0, fetchedAt: NOW } });
    await db.researchEarnings.create({ data: { symbol: T, reportDate: "2022-01-10", fetchedAt: NOW } });
    expect((await loadReports(db)).reports.size).toBe(0);
  });

  it("stays out of the Screener's and the checklist's tables, and has its own name on Today", async () => {
    await fetchResearchEarnings(db, new FakeProvider({ now: clock }), clock);
    expect(await db.researchEarnings.count()).toBeGreaterThan(1000);
    expect([await db.earningsEvent.count(), await db.earningsCoverage.count(), await db.symbol.count({ where: { symbol: A } })]).toEqual([0, 0, 0]);
    const runs = await db.ingestRun.findMany();
    expect(new Set(runs.map((r) => r.kind))).toEqual(new Set(["research-earnings"]));
    const [item] = groupActivity(runs as never, 5);
    expect(item.title).toBe("Research earnings refreshed 59 times");
    expect(item.detail).toMatch(/reports saved/);
  });
});

describe("the research stays research", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? (f === "generated" ? [] : files(p)) : /\.tsx?$/.test(f) ? [p] : [];
  });

  it("only the research fetch touches the research tables, and only research scripts use it", () => {
    const all = [...files("src"), ...files("scripts")].map((f) => ({ f: f.replaceAll("\\", "/"), text: readFileSync(f, "utf8") }));
    expect(all.filter((x) => /researchEarnings/.test(x.text)).map((x) => x.f)).toEqual(["src/lib/research/earnings-fetch.ts"]);
    expect(all.filter((x) => /research\/earnings-(fetch|v1)"/.test(x.text)).map((x) => x.f).sort()).toEqual(["scripts/research-earnings-fetch.ts", "scripts/research-earnings.ts"]);
  });

  it("the test command loads only the learn group", () => {
    for (const f of ["scripts/research-earnings.ts", "scripts/research-earnings-fetch.ts", "src/lib/research/earnings-fetch.ts", "src/lib/research/earnings-v1.ts"]) {
      expect(readFileSync(f, "utf8")).not.toMatch(/TEST_V2|UNIVERSE_V2\b|\bTEST\b/);
    }
  });
});
