import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { testDb } from "./helpers/db";

// These tests are about the quotes fetched right before the agent run. The first
// group mocks the run; the second uses the real one with only the model faked.
const mocks = vi.hoisted(() => ({ runAgent: vi.fn(), transport: vi.fn(), enabled: true }));
vi.mock("@/lib/agent/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/run")>()),
  runAgent: mocks.runAgent,
}));
vi.mock("@/lib/agent/config", () => ({
  agentConfig: () => ({ enabled: mocks.enabled, databaseUrl: "file:test.db", monthlyBudgetUsd: 10, maxRunUsd: 0.5, model: "sonnet" }),
}));
const scoring = vi.hoisted(() => ({ scoreSuggestions: vi.fn(async () => 0) }));
vi.mock("@/lib/agent/scoring", () => scoring);
vi.mock("@/lib/agent/cli", () => ({ claudeTransport: () => mocks.transport }));
import { agentMaintenance } from "@/lib/agent/maintenance";
import { STOPPED_DETAIL } from "@/lib/agent/run";
import { runScreen } from "@/lib/screen/run";

const { db, close } = testDb();
afterAll(close);

const PREOPEN = new Date("2026-12-09T13:35:00Z"); // Wed 8:35 AM ET, a scheduled run is due

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.runAgent.mockReset();
  mocks.enabled = true;
  await db.suggestion.deleteMany();
  await db.agentRun.deleteMany();
  await db.screenRun.deleteMany();
  await db.killSwitchChange.deleteMany();
  await db.quote.deleteMany();
  await db.ingestRun.deleteMany();
  await db.symbol.deleteMany();
  await db.symbol.createMany({ data: [{ symbol: "AAA", onWatchlist: true }, { symbol: "OFF", onWatchlist: false }] });
});

const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
/** A clock reading `ms` after `from`: the time a fetch that began then finishes. */
const done = (from: Date, ms = 5_000) => () => after(from, ms);

function counting(provider: MarketDataProvider) {
  const asked: string[][] = [];
  const wrapped: MarketDataProvider = {
    name: provider.name,
    getDailyBars: (s, r) => provider.getDailyBars(s, r),
    getQuotes: (s) => (asked.push(s), provider.getQuotes(s)),
    getPortfolio: () => provider.getPortfolio(),
  };
  return { asked, wrapped };
}

describe("quotes before a scheduled agent run", () => {
  it("fetches the watchlist and SPY first, then starts the run", async () => {
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    const result = await agentMaintenance(db, PREOPEN, "", wrapped, done(PREOPEN));
    expect(asked).toEqual([["AAA", "SPY"]]);
    expect(result.quotes?.status).toBe("ok");
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });

  it("pays for no quotes while the kill switch is on, and leaves the run to log its skip", async () => {
    await db.killSwitchChange.create({ data: { at: PREOPEN, on: true, source: "you" } });
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    const result = await agentMaintenance(db, PREOPEN, "", wrapped, done(PREOPEN));
    expect(asked).toEqual([]);
    expect(result.quotes).toBeNull();
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });

  it("still starts the run when the fetch fails, so the agent's own freshness rule decides", async () => {
    const failing: MarketDataProvider = {
      name: "stub",
      getDailyBars: async () => [],
      getQuotes: async () => { throw new Error("down"); },
      getPortfolio: async () => { throw new Error("down"); },
    };
    const result = await agentMaintenance(db, PREOPEN, "", failing, done(PREOPEN));
    expect(result.quotes?.status).toBe("failed");
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });

  it("doesn't fetch again within a few minutes of another quote run", async () => {
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    await agentMaintenance(db, PREOPEN, "", wrapped, done(PREOPEN));
    await agentMaintenance(db, new Date(PREOPEN.getTime() + 60_000), "", wrapped); // the run wasn't recorded (mocked)
    expect(asked).toHaveLength(1);
  });

  it("fetches nothing and starts no run on a market holiday, but still scores past picks", async () => {
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    const christmas = new Date("2026-12-25T13:35:00Z"); // Fri 8:35 AM ET
    const result = await agentMaintenance(db, christmas, "", wrapped);
    expect(asked).toEqual([]);
    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(result.quotes).toBeNull();
    expect(scoring.scoreSuggestions).toHaveBeenCalledTimes(1);
  });

  it("fetches nothing when the agent is off or no run is due", async () => {
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    mocks.enabled = false;
    await agentMaintenance(db, PREOPEN, "", wrapped, done(PREOPEN));
    mocks.enabled = true;
    await agentMaintenance(db, new Date("2026-12-09T23:00:00Z"), "", wrapped); // 6 PM ET
    expect(asked).toEqual([]);
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });
});

describe("the time a scheduled run is given", () => {
  const timeGiven = () => mocks.runAgent.mock.calls[0][3];

  it("is when the fetch finished, so the run can see the quotes it paid for", async () => {
    const { wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    await agentMaintenance(db, PREOPEN, "", wrapped, done(PREOPEN, 4_526));
    expect(timeGiven()).toEqual(after(PREOPEN, 4_526));
    expect(mocks.runAgent.mock.calls[0][4]).toBe("2026-12-09:preopen");
  });

  it("is when the fetch gave up, after a failed one", async () => {
    const failing = { ...counting(new FakeProvider()).wrapped, getQuotes: async () => { throw new Error("down"); } };
    await agentMaintenance(db, PREOPEN, "", failing, done(PREOPEN, 30_000));
    expect(timeGiven()).toEqual(after(PREOPEN, 30_000));
  });

  it("is the tick's own time when nothing was fetched", async () => {
    const clock = vi.fn(done(PREOPEN));
    await agentMaintenance(db, PREOPEN, "", undefined, clock);
    expect(timeGiven()).toEqual(PREOPEN);
    expect(clock).not.toHaveBeenCalled();
  });

  it("reads the real clock when none is passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: after(PREOPEN, 7_000) });
    try {
      await agentMaintenance(db, PREOPEN, "", counting(new FakeProvider({ now: () => PREOPEN })).wrapped);
      expect(timeGiven()).toEqual(after(PREOPEN, 7_000));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a slot that ends during the fetch", () => {
  it("leaves the pre-open run and starts the midday one at the next tick, without paying for quotes twice", async () => {
    const start = new Date("2026-12-09T17:29:58Z"); // 12:29:58 PM ET
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => start }));
    const result = await agentMaintenance(db, start, "", wrapped, done(start));
    expect(mocks.runAgent).not.toHaveBeenCalled();
    expect(result.quotes?.status).toBe("ok"); // still reported, so the worker logs its cost
    await agentMaintenance(db, after(start, 60_000), "", wrapped);
    expect(asked).toHaveLength(1);
    expect(mocks.runAgent.mock.calls.map((c) => c[4])).toEqual(["2026-12-09:midday"]);
  });

  it.each([
    ["a normal close", "2026-12-09T20:59:58Z"], // 3:59:58 PM ET
    ["a 1 PM close", "2026-12-24T17:59:58Z"], // Christmas Eve, 12:59:58 PM ET
  ])("starts no run after %s, then or later", async (_name, at) => {
    const start = new Date(at);
    const { wrapped } = counting(new FakeProvider({ seed: 1, now: () => start }));
    await agentMaintenance(db, start, "", wrapped, done(start));
    await agentMaintenance(db, after(start, 60_000), "", wrapped);
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });

  it("still starts the run when the fetch ends a moment before the close", async () => {
    const start = new Date("2026-12-09T20:59:50Z");
    const { wrapped } = counting(new FakeProvider({ seed: 1, now: () => start }));
    await agentMaintenance(db, start, "", wrapped, done(start, 9_999));
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });
});

describe("the prices the real run uses", () => {
  const OLD = after(PREOPEN, -13 * 60_000);
  type Stamped = Record<string, { last: number; ms: number }>; // ms after the fetch began

  /** Today's screen with AAA through the gate, and older quotes already stored. */
  async function setUp(old: Date | null = OLD) {
    const actual = await vi.importActual<typeof import("@/lib/agent/run")>("@/lib/agent/run");
    mocks.runAgent.mockImplementation(actual.runAgent);
    mocks.transport.mockResolvedValue({ raw: "{}", costUsd: 0.1, sessionId: null,
      value: { picks: [{ symbol: "AAA", thesis: "Synthetic evidence", risks: ["Synthetic uncertainty"], confidence: 0.6 }] } });
    await db.symbol.upsert({ where: { symbol: "SPY" }, create: { symbol: "SPY", onWatchlist: false }, update: {} });
    const run = await runScreen(db, { asOf: PREOPEN });
    await db.screenResult.deleteMany({ where: { screenRunId: run.id } });
    await db.screenResult.create({ data: { screenRunId: run.id, symbol: "AAA", score: 100, indicators: { atr14: 1 }, rules: {}, passed: true, eligible: true } });
    if (old) await db.quote.createMany({ data: ["AAA", "SPY"].map((symbol) => ({ symbol, ts: old, last: 100, fetchedAt: old })) });
  }
  const returning = (quotes: Stamped): MarketDataProvider => ({
    ...counting(new FakeProvider()).wrapped,
    getQuotes: async () => Object.entries(quotes).map(([symbol, q]) =>
      ({ symbol, ts: after(PREOPEN, q.ms), last: q.last, bid: q.last - 0.01, ask: q.last + 0.01, previousClose: 100 })),
  });
  const latest = () => db.agentRun.findFirstOrThrow({ orderBy: { id: "desc" }, include: { suggestions: true } });

  it("are the ones just fetched, even when stamped after the fetch began (the 2026-12-21 bug)", async () => {
    await setUp();
    await agentMaintenance(db, PREOPEN, "", returning({ AAA: { last: 110, ms: 1_690 }, SPY: { last: 205, ms: 2_130 } }), done(PREOPEN));
    const run = await latest();
    expect(run).toMatchObject({ status: "ok", scheduleKey: "2026-12-09:preopen", benchmarkPrice: 205 });
    expect(run.startedAt).toEqual(after(PREOPEN, 5_000));
    expect(run.suggestions).toHaveLength(3); // the agent's pick and both baselines, all from the same prices
    for (const s of run.suggestions) {
      expect(s.priceAtSuggestion).toBe(110);
      expect(s.priceObservedAt).toEqual(after(PREOPEN, 1_690));
      expect(s).toMatchObject({ stop: 108, target: 113 }); // 2 and 3 ATR from the fresh price, not from 100
    }
  });

  it("don't include one stamped after the fetch finished", async () => {
    await setUp();
    await agentMaintenance(db, PREOPEN, "", returning({ AAA: { last: 999, ms: 5_001 }, SPY: { last: 205, ms: 5_000 } }), done(PREOPEN));
    const run = await latest();
    expect(run.benchmarkPrice).toBe(205); // exactly at the finish still counts
    expect(run.suggestions.map((s) => s.priceAtSuggestion)).toEqual([100, 100, 100]);
  });

  it("fall back to a stored one for a stock the fetch missed", async () => {
    await setUp();
    await agentMaintenance(db, PREOPEN, "", returning({ SPY: { last: 205, ms: 1_000 } }), done(PREOPEN));
    const run = await latest();
    expect(run).toMatchObject({ status: "ok", benchmarkPrice: 205 });
    expect(run.suggestions[0].priceObservedAt).toEqual(OLD);
  });

  it("fall back to stored ones when the fetch fails, up to an hour old counted from its end", async () => {
    const failing = { ...counting(new FakeProvider()).wrapped, getQuotes: async () => { throw new Error("down"); } };
    await setUp(after(PREOPEN, 5_000 - 60 * 60_000));
    await agentMaintenance(db, PREOPEN, "", failing, done(PREOPEN));
    expect(await latest()).toMatchObject({ status: "ok", benchmarkPrice: 100 });

    await db.suggestion.deleteMany(); await db.agentRun.deleteMany(); await db.quote.deleteMany(); await db.ingestRun.deleteMany(); await db.screenRun.deleteMany();
    await setUp(after(PREOPEN, 4_999 - 60 * 60_000));
    await agentMaintenance(db, PREOPEN, "", failing, done(PREOPEN));
    expect(await latest()).toMatchObject({ status: "skipped", costUsd: 0 });
    expect(mocks.transport).toHaveBeenCalledTimes(1); // only the first of the two reached the model
  });

  it("aren't used at all if the kill switch turns on during the fetch", async () => {
    await setUp();
    const fresh = returning({ AAA: { last: 110, ms: 1_000 }, SPY: { last: 205, ms: 1_000 } });
    const stopping: MarketDataProvider = { ...fresh, getQuotes: async (s) => {
      await db.killSwitchChange.create({ data: { at: PREOPEN, on: true, source: "you" } });
      return fresh.getQuotes(s);
    } };
    await agentMaintenance(db, PREOPEN, "", stopping, done(PREOPEN));
    expect(await latest()).toMatchObject({ status: "skipped", detail: STOPPED_DETAIL, suggestions: [] });
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it("are always the fetched ones, however long the fetch took and whenever in it they were stamped", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 60_000 }), fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }),
      async (took, a, b) => {
        await db.suggestion.deleteMany(); await db.agentRun.deleteMany(); await db.quote.deleteMany(); await db.ingestRun.deleteMany(); await db.screenRun.deleteMany();
        await setUp();
        await agentMaintenance(db, PREOPEN, "", returning({
          AAA: { last: 110, ms: Math.floor(took * a) }, SPY: { last: 205, ms: Math.floor(took * b) },
        }), done(PREOPEN, took));
        const run = await latest();
        expect(run.benchmarkPrice).toBe(205);
        expect(run.suggestions.map((s) => s.priceAtSuggestion)).toEqual([110, 110, 110]);
      }), { numRuns: 20 });
  }, 30_000);
});
