import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { testDb } from "./helpers/db";

// The agent run itself is mocked: these tests are about the quotes fetched
// right before it, not about the model.
const mocks = vi.hoisted(() => ({ runAgent: vi.fn(), enabled: true }));
vi.mock("@/lib/agent/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/run")>()),
  runAgent: mocks.runAgent,
}));
vi.mock("@/lib/agent/config", () => ({
  agentConfig: () => ({ enabled: mocks.enabled, databaseUrl: "file:test.db", monthlyBudgetUsd: 10, maxRunUsd: 0.5, model: "sonnet" }),
}));
const scoring = vi.hoisted(() => ({ scoreSuggestions: vi.fn(async () => 0) }));
vi.mock("@/lib/agent/scoring", () => scoring);
vi.mock("@/lib/agent/cli", () => ({ claudeTransport: () => async () => ({}) }));
import { agentMaintenance } from "@/lib/agent/maintenance";

const { db, close } = testDb();
afterAll(close);

const PREOPEN = new Date("2026-12-09T13:35:00Z"); // Wed 8:35 AM ET, a scheduled run is due

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.enabled = true;
  await db.agentRun.deleteMany();
  await db.killSwitchChange.deleteMany();
  await db.quote.deleteMany();
  await db.ingestRun.deleteMany();
  await db.symbol.deleteMany();
  await db.symbol.createMany({ data: [{ symbol: "AAA", onWatchlist: true }, { symbol: "OFF", onWatchlist: false }] });
});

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
    const result = await agentMaintenance(db, PREOPEN, "", wrapped);
    expect(asked).toEqual([["AAA", "SPY"]]);
    expect(result.quotes?.status).toBe("ok");
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });

  it("pays for no quotes while the kill switch is on, and leaves the run to log its skip", async () => {
    await db.killSwitchChange.create({ data: { at: PREOPEN, on: true, source: "you" } });
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    const result = await agentMaintenance(db, PREOPEN, "", wrapped);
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
    const result = await agentMaintenance(db, PREOPEN, "", failing);
    expect(result.quotes?.status).toBe("failed");
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  });

  it("doesn't fetch again within a few minutes of another quote run", async () => {
    const { asked, wrapped } = counting(new FakeProvider({ seed: 1, now: () => PREOPEN }));
    await agentMaintenance(db, PREOPEN, "", wrapped);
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
    await agentMaintenance(db, PREOPEN, "", wrapped);
    mocks.enabled = true;
    await agentMaintenance(db, new Date("2026-12-09T23:00:00Z"), "", wrapped); // 6 PM ET
    expect(asked).toEqual([]);
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });
});
