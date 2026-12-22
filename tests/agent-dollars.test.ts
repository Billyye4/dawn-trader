import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECK_DAYS, CHECK_MIN_DAYS, CHECK_MIN_PICKS, CHECK_PICKS, DOLLAR_HORIZON, DOLLAR_SOURCE_LABEL, dollarsByPolicy, hadChoice, loadDollarScores, pickDollars, sampleNote, type DollarPick, type DollarTable,
} from "@/lib/agent/dollars";
import { RESEARCH_PROMPT_VERSION } from "@/lib/agent/schema";
import { CHECK_STOCKS, EXAMINED, WATCHLIST_ADDED } from "@/lib/research/universe";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const CYCLE = { start: "2026-12-21", due: "2027-01-20" };
const at = (date: string) => new Date(date + "T00:00:00Z");

/** One recorded set: the agent's pick and its two baselines, with made-up 5-session returns. */
function set(runId: number, returns: { agent: number | null; strongest_trend?: number | null; random?: number | null; spy?: number }, over: Partial<DollarPick> & { date?: string } = {}): DollarPick[] {
  const { date = "2026-12-30", ...rest } = over;
  return (["agent", "strongest_trend", "random"] as const).map((source) => {
    const r = source === "agent" ? returns.agent : returns[source] === undefined ? 0 : returns[source]!;
    return {
      runId, pairIndex: 0, policy: "screen-only", source, day: "2026-12-22",
      score: r === null ? null : { returnPct: r, benchmarkReturnPct: returns.spy ?? 0, observedAt: at(date) },
      ...rest,
    };
  });
}
const row = (t: DollarTable, source: string) => t.rows.find((r) => r.source === source)!;
const research = (picks: DollarPick[], cents = 10_000) => dollarsByPolicy(picks, cents, CYCLE)["screen-only"];

describe("what one pick would have made", () => {
  it.each([
    ["a gain", 10_000, 3, 2.8],
    ["a loss", 10_000, -0.5, -0.7],
    ["no move still pays the cost", 10_000, 0, -0.2],
    ["a gain smaller than the cost is a loss", 10_000, 0.1, -0.1],
    ["a gain equal to the cost is nothing", 10_000, 0.2, 0],
    ["the smallest amount", 100, 3, 0.028],
    ["the largest amount", 1_000_000, 3, 280],
    ["a stock that goes to zero", 10_000, -100, -100.2],
  ])("%s", (_name, cents, returnPct, dollars) => {
    expect(pickDollars(cents, returnPct)).toBeCloseTo(dollars, 8);
  });

  it("uses the backtest's cost estimate unless told otherwise", () => {
    expect(pickDollars(10_000, 1, 0)).toBeCloseTo(1);
    expect(pickDollars(10_000, 1, 50)).toBeCloseTo(0.5);
  });
});

describe("the dollar tables", () => {
  it("add up each source and SPY after costs", () => {
    const t = research([...set(1, { agent: 3, strongest_trend: 1, random: -0.5, spy: 0.6 }), ...set(2, { agent: -1, strongest_trend: 2, random: 0.2, spy: 1 })]);
    expect(t).toMatchObject({ picks: 2, cyclePicks: 2, waiting: 0 });
    expect(row(t, "agent").totalDollars).toBeCloseTo(2.8 - 1.2);
    expect(row(t, "strongest_trend").totalDollars).toBeCloseTo(0.8 + 1.8);
    expect(row(t, "random").totalDollars).toBeCloseTo(-0.7 + 0);
    expect(row(t, "spy").totalDollars).toBeCloseTo(0.4 + 0.8);
    expect(row(t, "agent").averageDollars).toBeCloseTo(0.8);
  });

  it("are empty, not zero-filled averages, with no picks", () => {
    for (const t of Object.values(dollarsByPolicy([], 10_000, CYCLE))) {
      expect(t).toMatchObject({ picks: 0, cyclePicks: 0, waiting: 0 });
      expect(t.rows.map((r) => r.source)).toEqual(["agent", "strongest_trend", "random", "spy"]);
      expect(t.rows.every((r) => r.averageDollars === null && r.totalDollars === 0)).toBe(true);
    }
  });

  it.each(["agent", "strongest_trend", "random"] as const)("leave out a whole set while %s has no score", (missing) => {
    const t = research([...set(1, { agent: 5, strongest_trend: 5, random: 5, [missing]: null }), ...set(2, { agent: 1.2 })]);
    expect(t).toMatchObject({ picks: 1, waiting: 1 });
    expect(row(t, "agent").totalDollars).toBeCloseTo(1);
    expect(row(t, "strongest_trend").totalDollars).toBeCloseTo(-0.2);
  });

  it("count a set with a baseline row missing as waiting, and ignore baselines with no agent pick", () => {
    expect(research(set(1, { agent: 5 }).filter((p) => p.source !== "random"))).toMatchObject({ picks: 0, waiting: 1 });
    expect(research(set(1, { agent: 5 }).filter((p) => p.source !== "agent"))).toMatchObject({ picks: 0, waiting: 0 });
  });

  it("keep several picks from one run apart", () => {
    const t = research([...set(1, { agent: 1.2 }), ...set(1, { agent: 2.2 }, { pairIndex: 1 })]);
    expect(t.picks).toBe(2);
    expect(row(t, "agent").totalDollars).toBeCloseTo(3);
  });

  it("never pool gated and research-mode picks; an unknown mode counts as research", () => {
    const t = dollarsByPolicy([
      ...set(1, { agent: 10.2 }, { policy: "gated" }), ...set(2, { agent: 1.2 }), ...set(3, { agent: 2.2 }, { policy: null }),
    ], 10_000, CYCLE);
    expect(t.gated.picks).toBe(1);
    expect(row(t.gated, "agent").totalDollars).toBeCloseTo(10);
    expect(t["screen-only"].picks).toBe(2);
    expect(row(t["screen-only"], "agent").totalDollars).toBeCloseTo(3);
  });

  it.each([
    ["2026-12-20", 0], ["2026-12-21", 1], ["2027-01-20", 1], ["2027-01-21", 0],
  ])("a 5th session on %s puts %i pick in the cycle", (date, n) => {
    const t = research(set(1, { agent: 1.2 }, { date }));
    expect(t).toMatchObject({ picks: 1, cyclePicks: n });
    expect(row(t, "agent").cycleDollars).toBeCloseTo(n);
    expect(row(t, "agent").totalDollars).toBeCloseTo(1);
  });
});

describe("how many different days the picks came from", () => {
  it("counts each day once, all time and this cycle", () => {
    const t = research([
      ...set(1, { agent: 1 }, { day: "2026-12-10", date: "2026-12-17" }), // last cycle
      ...set(2, { agent: 1 }), ...set(2, { agent: 1 }, { pairIndex: 1 }), ...set(3, { agent: 1 }), // one day, two runs
      ...set(4, { agent: 1 }, { day: "2026-12-23" }),
      ...set(5, { agent: null }, { day: "2026-12-24" }), // still waiting
    ]);
    expect(t).toMatchObject({ picks: 5, days: 3, cyclePicks: 4, cycleDays: 2, waiting: 1 });
  });
  it("is 0 with no picks", () => expect(research([])).toMatchObject({ days: 0, cycleDays: 0 }));
});

describe("dollar table properties", () => {
  const pct = fc.double({ min: -99, max: 300, noNaN: true });
  const sets = fc.array(fc.record({ agent: fc.option(pct), strongest_trend: fc.option(pct), random: fc.option(pct), spy: pct, day: fc.integer({ min: 10, max: 31 }) }), { maxLength: 12 });
  const build = (xs: { agent: number | null; strongest_trend: number | null; random: number | null; spy: number; day: number }[]) =>
    xs.flatMap((x, i) => set(i + 1, x, { date: `2026-12-${x.day}` }));

  it("doubling the amount doubles every total", () => {
    fc.assert(fc.property(sets, fc.integer({ min: 100, max: 500_000 }), (xs, cents) => {
      const a = research(build(xs), cents), b = research(build(xs), cents * 2);
      a.rows.forEach((r, i) => {
        expect(b.rows[i].totalDollars).toBeCloseTo(r.totalDollars * 2, 5);
        expect(b.rows[i].cycleDollars).toBeCloseTo(r.cycleDollars * 2, 5);
      });
    }));
  });

  it("the order of the picks doesn't matter, and every agent pick is counted or waiting", () => {
    fc.assert(fc.property(sets, (xs) => {
      const picks = build(xs), a = research(picks), b = research([...picks].reverse());
      expect([b.picks, b.cyclePicks, b.waiting]).toEqual([a.picks, a.cyclePicks, a.waiting]);
      expect(a.picks + a.waiting).toBe(xs.length);
      expect(a.cyclePicks).toBeLessThanOrEqual(a.picks);
      a.rows.forEach((r, i) => expect(b.rows[i].totalDollars).toBeCloseTo(r.totalDollars, 6));
    }));
  });

  it("an agent that always picks what a baseline picks makes exactly the same", () => {
    fc.assert(fc.property(fc.array(pct, { maxLength: 10 }), (xs) => {
      const t = research(xs.flatMap((x, i) => set(i + 1, { agent: x, strongest_trend: x, random: x, spy: x })));
      for (const r of t.rows) expect(r.totalDollars).toBe(t.rows[0].totalDollars);
    }));
  });
});

describe("how much the number of picks can say", () => {
  it.each([
    [0, 0, "too few to judge"], [9, 9, "too few to judge"], [9, 20, "too few to judge"], [40, 9, "too few to judge"], [500, 9, "too few to judge"],
    [10, 10, "not enough for a verdict yet"], [39, 20, "not enough for a verdict yet"], [40, 19, "not enough for a verdict yet"], [500, 19, "not enough for a verdict yet"],
    [40, 20, "enough to run the research check"], [500, 200, "enough to run the research check"],
  ])("%i picks from %i days: %s", (picks, days, text) => expect(sampleNote(picks, days)).toBe(text));

  it("matches the numbers written down in the research note", () => {
    const note = readFileSync("docs/research/agent-research-mode-v3.md", "utf8");
    expect(note).toContain(`once ${CHECK_PICKS} agent picks from at least ${CHECK_DAYS} different days have a ${DOLLAR_HORIZON}-session score, or on 2027-02-15`);
    expect(note).toContain(`fewer than ${CHECK_MIN_PICKS} scored picks that had a choice, or picks from fewer than ${CHECK_MIN_DAYS} different days`);
    expect(note).toContain(`the 10 already watched: ${EXAMINED.join(", ")};`);
    expect(note).toContain(`20 added: ${WATCHLIST_ADDED.join(", ")}.`);
  });

  it("leaves the two older notes closed", () => {
    for (const f of ["agent-research-mode.md", "agent-research-mode-v2.md"]) {
      const result = readFileSync("docs/research/" + f, "utf8").split("## Result")[1];
      expect(result).toContain("**Closed without running, 2026-12-22.**");
    }
  });
});

describe("loading from the database", () => {
  const now = new Date("2027-01-05T15:00:00Z");
  let covering = 0;
  /** A stored screen over these stocks. */
  async function screened(symbols: readonly string[]) {
    const { id } = await db.screenRun.create({ data: {
      ts: now, asOf: now, kind: "live", ruleSetVersion: "t", validationVersion: "t", config: {}, cacheKey: `k${Math.random()}`, watchlistKey: "t",
      results: { create: symbols.map((symbol) => ({ symbol, score: 0, indicators: {}, rules: [], passed: false, eligible: false })) },
    } });
    return id;
  }
  beforeEach(async () => {
    await db.agentRun.deleteMany();
    await db.screenRun.deleteMany();
    covering = await screened(CHECK_STOCKS);
  });

  async function run(data: { screenRunId?: number | null; startedAt?: Date; costUsd?: number | null; reservedCents?: number; candidatePolicy?: string; promptVersion?: string; context?: object } = {}) {
    return db.agentRun.create({ data: {
      startedAt: new Date("2026-12-22T14:00:00Z"), status: "ok", promptVersion: RESEARCH_PROMPT_VERSION, ownerPid: 0, seed: 1,
      costUsd: 0, candidatePolicy: "screen-only", screenRunId: covering, ...data,
    } });
  }
  async function suggest(agentRunId: number, source: string, scores: Record<number, number>, sessionDate = "2026-12-22") {
    const createdAt = new Date("2026-12-22T14:00:00Z");
    const s = await db.suggestion.create({ data: { agentRunId, source, pairIndex: 0, symbol: "FICTA", thesis: "Fixture", risks: ["Fixture"], createdAt,
      sessionDate, priceAtSuggestion: 50, priceObservedAt: createdAt, stop: 48, target: 55 } });
    for (const [days, returnPct] of Object.entries(scores)) {
      await db.suggestionScore.create({ data: { suggestionId: s.id, horizonDays: Number(days), returnPct, benchmarkReturnPct: 0.7, excessReturnPct: returnPct - 0.7, observedAt: at("2026-12-30"), computedAt: now } });
    }
  }

  it("uses only the 5-session score", async () => {
    const r = await run();
    for (const source of ["agent", "strongest_trend", "random"]) await suggest(r.id, source, { 1: 50, 5: 3.2, 20: 90 });
    const s = await loadDollarScores(db, now, 10_000, 20);
    expect(s.cycle).toEqual(CYCLE);
    expect(s.tables["screen-only"]).toMatchObject({ picks: 1, cyclePicks: 1, waiting: 0 });
    expect(row(s.tables["screen-only"], "agent").cycleDollars).toBeCloseTo(3);
    expect(row(s.tables["screen-only"], "spy").cycleDollars).toBeCloseTo(0.5);
    expect(s.tables.gated.picks).toBe(0);
    expect(s.checkPicks).toBe(1);
  });

  it("shows a pick with only a 1-session score as waiting", async () => {
    const r = await run();
    for (const source of ["agent", "strongest_trend", "random"]) await suggest(r.id, source, { 1: 2 });
    const s = await loadDollarScores(db, now, 10_000, 20);
    expect(s.tables["screen-only"]).toMatchObject({ picks: 0, waiting: 1 });
    expect(s.checkPicks).toBe(0);
  });

  it("counts for the research check only research-mode picks made with its prompt version", async () => {
    await suggest((await run()).id, "agent", { 5: 1 });
    await suggest((await run({ candidatePolicy: "gated" })).id, "agent", { 5: 1 });
    await suggest((await run({ promptVersion: "suggestions-v9" })).id, "agent", { 5: 1 });
    await suggest((await run()).id, "random", { 5: 1 });
    expect((await loadDollarScores(db, now, 10_000, 20)).checkPicks).toBe(1);
  });

  it.each([
    ["exactly the 30", [...CHECK_STOCKS], 1],
    ["the 30 and one more", [...CHECK_STOCKS, "FICTA"], 1],
    ["the old 10", [...EXAMINED], 0],
    ["one of the 30 swapped for another stock", [...CHECK_STOCKS.slice(1), "FICTA"], 0],
    ["one of the 30 missing", CHECK_STOCKS.slice(1), 0],
    ["no screen recorded", null, 0],
  ] as [string, string[] | null, number][])("a run whose screen covered %s", async (_name, symbols, counted) => {
    await suggest((await run({ screenRunId: symbols && await screened(symbols) })).id, "agent", { 5: 1 });
    const s = await loadDollarScores(db, now, 10_000, 20);
    expect([s.checkPicks, s.checkDays]).toEqual([counted, counted]);
    expect(s.tables["screen-only"].waiting).toBe(1); // the dollar table still shows every pick
  });

  it("counts the days of the picks in the dollar table", async () => {
    for (const day of ["2026-12-22", "2026-12-22", "2026-12-23"]) {
      const { id } = await run();
      for (const source of ["agent", "strongest_trend", "random"]) await suggest(id, source, { 5: 1 }, day);
    }
    expect((await loadDollarScores(db, now, 10_000, 20)).tables["screen-only"]).toMatchObject({ picks: 3, days: 2, cyclePicks: 3, cycleDays: 2 });
  });

  it("counts the different days those picks came from", async () => {
    for (const day of ["2026-12-22", "2026-12-22", "2026-12-23", "2026-12-28"]) await suggest((await run()).id, "agent", { 5: 1 }, day);
    await suggest((await run({ screenRunId: null })).id, "agent", { 5: 1 }, "2026-12-29"); // not in the check
    await suggest((await run()).id, "agent", { 1: 1 }, "2026-12-30"); // not scored yet
    expect(await loadDollarScores(db, now, 10_000, 20)).toMatchObject({ checkPicks: 4, checkDays: 3 });
  });

  it("says how many of those had more than one stock to choose from", async () => {
    const stocks = (n: number) => ({ candidates: ["FICTA", "FICTB", "FICTC"].slice(0, n).map((symbol) => ({ symbol })) });
    for (const context of [stocks(1), stocks(2), stocks(3), undefined, { candidates: "nope" }]) {
      await suggest((await run({ context })).id, "agent", { 5: 1 });
    }
    // Not counted however many stocks they had: a gated run, a pick with no 5-session score, a baseline.
    await suggest((await run({ context: stocks(3), candidatePolicy: "gated" })).id, "agent", { 5: 1 });
    await suggest((await run({ context: stocks(3) })).id, "agent", { 1: 1 });
    await suggest((await run({ context: stocks(3) })).id, "strongest_trend", { 5: 1 });
    expect(await loadDollarScores(db, now, 10_000, 20)).toMatchObject({ checkPicks: 5, checkPicksWithChoice: 2 });
  });

  it.each([
    [undefined, false], [null, false], ["text", false], [{}, false], [{ candidates: null }, false], [{ candidates: { length: 5 } }, false],
    [{ candidates: [] }, false], [{ candidates: [{}] }, false], [{ candidates: [{}, {}] }, true],
  ])("reads a stored context defensively: %j", (context, choice) => expect(hadChoice(context)).toBe(choice));

  it("leaves an old top_score row out: that set waits instead of using it as strongest trend", async () => {
    const r = await run();
    for (const source of ["agent", "top_score", "random"]) await suggest(r.id, source, { 5: 1 });
    expect((await loadDollarScores(db, now, 10_000, 20)).tables["screen-only"]).toMatchObject({ picks: 0, waiting: 1 });
    expect(DOLLAR_SOURCE_LABEL).toEqual({ agent: "Agent", strongest_trend: "Strongest trend", random: "Random", spy: "SPY" });
  });

  it("follows the billing day, also in a short month", async () => {
    const r = await run();
    for (const source of ["agent", "strongest_trend", "random"]) await suggest(r.id, source, { 5: 1.2 });
    const jan = await loadDollarScores(db, now, 10_000, 1);
    expect(jan.cycle).toEqual({ start: "2027-01-02", due: "2027-02-01" });
    expect(jan.tables["screen-only"]).toMatchObject({ picks: 1, cyclePicks: 0 });
    expect((await loadDollarScores(db, new Date("2027-02-10T15:00:00Z"), 10_000, 31)).cycle).toEqual({ start: "2027-02-01", due: "2027-02-28" });
  });

  it("adds up this cycle's run costs, holding an unsettled run at its reservation", async () => {
    await run({ costUsd: 0.2 });
    await run({ costUsd: null, reservedCents: 50 });
    await run({ costUsd: 9, startedAt: new Date("2026-12-21T04:59:00Z") }); // Dec 20, 11:59 PM ET: last cycle
    await run({ costUsd: 0.01, startedAt: new Date("2026-12-21T05:00:00Z") }); // midnight ET: this one
    expect((await loadDollarScores(db, now, 10_000, 20)).agentCostUsd).toBeCloseTo(0.71);
  });

  it("writes nothing", async () => {
    const r = await run();
    await suggest(r.id, "agent", { 5: 1 });
    const read = async () => JSON.stringify([await db.agentRun.findMany(), await db.suggestion.findMany(), await db.suggestionScore.findMany()]);
    const before = await read();
    await loadDollarScores(db, now, 10_000, 20);
    expect(await read()).toBe(before);
  });
});

describe("pretend money stays out of real decisions", () => {
  it("nothing that checks, ingests, runs or picks imports the dollar view or the pretend amount", () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.name === "generated" ? [] : e.isDirectory() ? files(path.join(dir, e.name)) : /\.(ts|tsx|mts|mjs)$/.test(e.name) ? [path.join(dir, e.name)] : []);
    const users = ["src", "scripts", "mcp-server"].flatMap(files)
      .filter((f) => /agent\/(dollars|pretend-amount|pretend-cookie)"|\.\/(dollars|pretend-amount|pretend-cookie)"/.test(readFileSync(f, "utf8")))
      .map((f) => f.replaceAll("\\", "/")).sort();
    expect(users).toEqual([
      "src/app/agent/DollarPanel.tsx", "src/app/agent/page.tsx", "src/app/page.tsx",
      "src/app/settings/actions.ts", "src/app/settings/page.tsx", "src/lib/agent/pretend-cookie.ts",
    ]);
  });
});
