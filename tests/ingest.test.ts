import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { ingestDailyBars, ingestPortfolio, ingestQuotes } from "@/lib/ingest/ingest";
import type { BarInput, MarketDataProvider, PortfolioInput, QuoteInput } from "@/lib/ingest/types";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2026-12-04T21:00:00Z"); // a Friday, after the close
const RANGE = { from: new Date("2026-11-01T00:00:00Z"), to: NOW };

beforeEach(async () => {
  await db.bar.deleteMany();
  await db.quote.deleteMany();
  await db.portfolioSnapshot.deleteMany();
  await db.ingestRun.deleteMany();
  await db.symbol.deleteMany();
  await db.symbol.createMany({
    data: [
      { symbol: "AAA", onWatchlist: true },
      { symbol: "BBB", onWatchlist: true },
      { symbol: "OFF", onWatchlist: false },
    ],
  });
});

/** A provider that returns exactly what a test hands it. */
function stub(parts: {
  bars?: BarInput[];
  quotes?: QuoteInput[];
  portfolio?: PortfolioInput;
  fail?: string;
}): MarketDataProvider {
  const maybeFail = () => {
    if (parts.fail) throw new Error(parts.fail);
  };
  return {
    name: "stub",
    getDailyBars: async () => (maybeFail(), parts.bars ?? []),
    getQuotes: async () => (maybeFail(), parts.quotes ?? []),
    getPortfolio: async () => {
      maybeFail();
      if (!parts.portfolio) throw new Error("no portfolio");
      return parts.portfolio;
    },
    getEarnings: async (_symbols, window) => (maybeFail(), { ...window, events: [] }),
  };
}

const bar = (over: Partial<BarInput> = {}): BarInput => ({
  symbol: "AAA",
  interval: "day",
  ts: new Date("2026-12-03T00:00:00Z"),
  open: 10,
  high: 11,
  low: 9,
  close: 10.5,
  volume: 1000,
  ...over,
});

describe("ingestDailyBars", () => {
  it("writes the watchlist's bars and skips symbols off the watchlist", async () => {
    const provider = new FakeProvider({ seed: 7 });
    const result = await ingestDailyBars(db, { provider, range: RANGE, now: NOW });

    expect(result.status).toBe("ok");
    expect(result.written).toBeGreaterThan(0);
    const symbols = await db.bar.groupBy({ by: ["symbol"], _count: true });
    expect(symbols.map((s) => s.symbol).sort()).toEqual(["AAA", "BBB"]);
  });

  it("is idempotent: a rerun leaves the same rows", async () => {
    const provider = new FakeProvider({ seed: 7 });
    await ingestDailyBars(db, { provider, range: RANGE, now: NOW });
    const first = await db.bar.findMany({ orderBy: [{ symbol: "asc" }, { ts: "asc" }] });
    await ingestDailyBars(db, { provider, range: RANGE, now: NOW });
    const second = await db.bar.findMany({ orderBy: [{ symbol: "asc" }, { ts: "asc" }] });

    expect(second).toEqual(first);
  });

  it("flags a stock the answer left out, once, and still saves the others", async () => {
    const result = await ingestDailyBars(db, { provider: stub({ bars: [bar(), bar({ ts: new Date("2026-12-02T00:00:00Z") })] }), range: RANGE, now: NOW });
    expect(result).toMatchObject({ status: "partial", written: 2, rejected: [{ symbol: "BBB", reason: "no daily bars returned" }] });
    // One whose only bar was refused already has its reason.
    const bad = await ingestDailyBars(db, { provider: stub({ bars: [bar(), bar({ symbol: "BBB", close: -1 })] }), range: RANGE, now: NOW });
    expect(bad.rejected).toHaveLength(1);
  });

  it("overwrites a bar when the provider revises it", async () => {
    await ingestDailyBars(db, { provider: stub({ bars: [bar()] }), range: RANGE, now: NOW });
    await ingestDailyBars(db, {
      provider: stub({ bars: [bar({ close: 10.8, high: 11.2 })] }),
      range: RANGE,
      now: NOW,
    });
    const rows = await db.bar.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].close).toBe(10.8);
  });

  it("skips invalid bars, keeps the valid ones, and says why", async () => {
    const provider = stub({
      bars: [
        bar(),
        bar({ ts: new Date("2026-12-02T00:00:00Z"), high: 8 }), // high below low
        bar({ ts: new Date("2026-12-01T00:00:00Z"), close: -1 }),
        bar({ ts: new Date("2026-12-07T00:00:00Z") }), // after `now`
        bar({ symbol: "ZZZ" }), // not requested
      ],
    });
    const result = await ingestDailyBars(db, { provider, range: RANGE, now: NOW });

    expect(result.status).toBe("partial");
    expect(result.written).toBe(1);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining("high is below"),
      expect.stringContaining("expected number to be >0"),
      "bar starts in the future",
      "symbol was not requested",
      "no daily bars returned", // BBB, which the answer left out
    ]);
    expect(result.rejected.at(-1)?.symbol).toBe("BBB");
    expect(await db.bar.count()).toBe(1);
    const run = await db.ingestRun.findUniqueOrThrow({ where: { id: result.runId } });
    expect(run).toMatchObject({ status: "partial", written: 1, rejected: 5 });
  });

  it("records a failed run instead of throwing", async () => {
    const result = await ingestDailyBars(db, {
      provider: stub({ fail: "broker unreachable" }),
      range: RANGE,
      now: NOW,
    });
    expect(result).toMatchObject({ status: "failed", error: "broker unreachable" });
    const run = await db.ingestRun.findUniqueOrThrow({ where: { id: result.runId } });
    expect(run.status).toBe("failed");
    expect(run.finishedAt).not.toBeNull();
  });

  it("does nothing on an empty watchlist", async () => {
    await db.symbol.updateMany({ data: { onWatchlist: false } });
    const result = await ingestDailyBars(db, {
      provider: new FakeProvider(),
      range: RANGE,
      now: NOW,
    });
    expect(result).toMatchObject({ status: "ok", written: 0 });
  });
});

describe("ingestQuotes", () => {
  const quote = (over: Partial<QuoteInput> = {}): QuoteInput => ({
    symbol: "AAA",
    ts: new Date("2026-12-04T20:59:30Z"),
    last: 10.5,
    bid: 10.49,
    ask: 10.51,
    previousClose: 10.2,
    ...over,
  });

  it("writes quotes and reports symbols with none", async () => {
    const result = await ingestQuotes(db, { provider: stub({ quotes: [quote()] }), now: NOW });
    expect(result.status).toBe("partial");
    expect(result.rejected).toEqual([{ symbol: "BBB", reason: "no quote returned" }]);
    expect(await db.quote.count()).toBe(1);
  });

  it("rejects a crossed market", async () => {
    const result = await ingestQuotes(db, {
      provider: stub({ quotes: [quote({ bid: 10.6, ask: 10.5 }), quote({ symbol: "BBB" })] }),
      now: NOW,
    });
    expect(result.rejected).toEqual([{ symbol: "AAA", reason: "bid is above ask" }]);
  });
});

describe("ingestPortfolio", () => {
  const portfolio: PortfolioInput = {
    ts: NOW,
    accountValue: 1000,
    cash: 400,
    buyingPower: 400,
    positions: [{ symbol: "AAA", quantity: 2, avgCost: 250, marketValue: 600 }],
  };

  it("writes a snapshot with its positions, once", async () => {
    const provider = stub({ portfolio });
    expect((await ingestPortfolio(db, { provider, now: NOW })).written).toBe(1);
    expect((await ingestPortfolio(db, { provider, now: NOW })).written).toBe(0);

    const snaps = await db.portfolioSnapshot.findMany({ include: { positions: true } });
    expect(snaps).toHaveLength(1);
    expect(snaps[0].positions).toEqual([
      expect.objectContaining({ symbol: "AAA", quantity: 2 }),
    ]);
  });

  it("writes nothing when any part is invalid", async () => {
    const bad = { ...portfolio, positions: [...portfolio.positions, { ...portfolio.positions[0] }] };
    const result = await ingestPortfolio(db, { provider: stub({ portfolio: bad }), now: NOW });
    expect(result).toMatchObject({ status: "partial", written: 0 });
    expect(await db.portfolioSnapshot.count()).toBe(0);
  });
});

describe("FakeProvider", () => {
  it("is deterministic and skips weekends", async () => {
    const a = await new FakeProvider({ seed: 3 }).getDailyBars(["AAA"], RANGE);
    const b = await new FakeProvider({ seed: 3 }).getDailyBars(["AAA"], RANGE);
    expect(a).toEqual(b);
    expect(a.every((x) => ![0, 6].includes(x.ts.getUTCDay()))).toBe(true);
  });

  it("gives a bar the same price whatever range is asked for", async () => {
    const p = new FakeProvider({ seed: 3 });
    const wide = await p.getDailyBars(["AAA"], RANGE);
    const narrow = await p.getDailyBars(["AAA"], { from: new Date("2026-12-01T00:00:00Z"), to: NOW });
    expect(narrow).toEqual(wide.filter((x) => x.ts >= new Date("2026-12-01T00:00:00Z")));
  });
});

describe("worker tick", () => {
  it("runs every job on a fresh database, then nothing until something is due", async () => {
    const { tick } = await import("@/lib/worker/tick");
    const provider = new FakeProvider({ seed: 1, now: () => NOW });
    const attempts = new Map();

    const first = await tick(db, provider, NOW, attempts);
    expect(first.map((r) => [r.kind, r.status])).toEqual([
      ["bars", "ok"],
      ["quotes", "ok"],
      ["portfolio", "ok"],
      ["earnings", "ok"],
    ]);
    // The first bar fetch backfills years of history for the backtest gate.
    const oldest = await db.bar.findFirstOrThrow({ orderBy: { ts: "asc" } });
    expect(oldest.ts.getTime()).toBeLessThan(new Date("2024-01-01").getTime());

    const later = new Date(NOW.getTime() + 60_000);
    expect(await tick(db, provider, later, attempts)).toEqual([]);
  });

  it("waits before retrying a failed job", async () => {
    const { tick, RETRY_AFTER_MS } = await import("@/lib/worker/tick");
    const failing = stub({ fail: "down" });
    const attempts = new Map();
    expect((await tick(db, failing, NOW, attempts)).every((r) => r.status === "failed")).toBe(true);
    expect(await tick(db, failing, new Date(NOW.getTime() + 60_000), attempts)).toEqual([]);
    expect(await tick(db, failing, new Date(NOW.getTime() + RETRY_AFTER_MS), attempts)).toHaveLength(4);
  });

  it("backfills a newly added symbol on the next tick, and only that symbol", async () => {
    const { tick } = await import("@/lib/worker/tick");
    const fake = new FakeProvider({ seed: 1, now: () => NOW });
    const asked: string[][] = [];
    const provider: MarketDataProvider = {
      name: "fake",
      getDailyBars: (symbols, range) => (asked.push(symbols), fake.getDailyBars(symbols, range)),
      getQuotes: (symbols) => fake.getQuotes(symbols),
      getPortfolio: () => fake.getPortfolio(),
    };
    const attempts = new Map();
    const backfilled = new Set<string>();
    await tick(db, provider, NOW, attempts, backfilled);
    const aaaBefore = await db.bar.count({ where: { symbol: "AAA" } });

    await db.symbol.create({ data: { symbol: "CCC", onWatchlist: true } });
    asked.length = 0;
    const later = new Date(NOW.getTime() + 60_000);
    const next = await tick(db, provider, later, attempts, backfilled);
    expect(next.map((r) => [r.kind, r.status])).toEqual([["bars", "ok"]]);
    expect(asked).toEqual([["CCC"]]);
    const oldest = await db.bar.findFirstOrThrow({ where: { symbol: "CCC" }, orderBy: { ts: "asc" } });
    expect(oldest.ts.getTime()).toBeLessThan(new Date("2024-01-01").getTime());
    expect(await db.bar.count({ where: { symbol: "AAA" } })).toBe(aaaBefore);

    expect(await tick(db, provider, new Date(later.getTime() + 60_000), attempts, backfilled)).toEqual([]);
  });

  it("asks for an unknown new symbol once, but retries a backfill that failed", async () => {
    const { tick, RETRY_AFTER_MS } = await import("@/lib/worker/tick");
    const fake = new FakeProvider({ seed: 1, now: () => NOW });
    await tick(db, fake, NOW, new Map());
    await db.symbol.create({ data: { symbol: "ZZZ", onWatchlist: true } });

    // A provider that knows no ZZZ returns nothing: the run says so, and still counts as asked.
    const unknown = stub({});
    const attempts = new Map();
    const backfilled = new Set<string>();
    const t1 = new Date(NOW.getTime() + 60_000);
    expect((await tick(db, unknown, t1, attempts, backfilled)).map((r) => [r.kind, r.status])).toEqual([["bars", "partial"]]);
    expect(await tick(db, unknown, new Date(t1.getTime() + RETRY_AFTER_MS), attempts, backfilled)).toEqual([]);

    // A failed run doesn't count as asked: it retries after the usual wait.
    const failing = stub({ fail: "down" });
    const fresh = new Map();
    const none = new Set<string>();
    expect((await tick(db, failing, t1, fresh, none)).map((r) => r.status)).toEqual(["failed"]);
    expect(await tick(db, failing, new Date(t1.getTime() + 60_000), fresh, none)).toEqual([]);
    expect(await tick(db, failing, new Date(t1.getTime() + RETRY_AFTER_MS), fresh, none)).toHaveLength(1);
  });

  describe("a stock whose stored prices stop before SPY's", () => {
    const DAY = 86_400_000;
    /** A provider that records what each bar fetch asked for. `through` ends its data early; `fail` breaks it. */
    function recording(o: { now?: Date; through?: string; fail?: string } = {}) {
      const fake = new FakeProvider({ seed: 1, now: () => o.now ?? NOW });
      const asked: { symbols: string[]; from: string }[] = [];
      const provider: MarketDataProvider = {
        name: "fake",
        getDailyBars: async (symbols, range) => {
          asked.push({ symbols, from: range.from.toISOString().slice(0, 10) });
          if (o.fail) throw new Error(o.fail);
          const bars = await fake.getDailyBars(symbols, range);
          return o.through ? bars.filter((b) => b.ts.toISOString().slice(0, 10) <= o.through!) : bars;
        },
        getQuotes: (symbols) => fake.getQuotes(symbols),
        getPortfolio: () => fake.getPortfolio(),
        getEarnings: (symbols, window) => fake.getEarnings(symbols, window),
      };
      return { provider, asked };
    }
    /** AAA, BBB and SPY up to date, and OLD on the watchlist with prices only through `last`. */
    async function withOld(last: string) {
      const { tick } = await import("@/lib/worker/tick");
      await tick(db, recording().provider, NOW, new Map());
      await db.symbol.create({ data: { symbol: "OLD", onWatchlist: true } });
      const bars = await new FakeProvider({ seed: 1, now: () => NOW }).getDailyBars(["OLD"], { from: new Date("2026-06-01T00:00:00Z"), to: new Date(last + "T12:00:00Z") });
      await db.bar.createMany({ data: bars.map((b) => ({ ...b, fetchedAt: NOW })) });
      return tick;
    }
    const newest = async (symbol: string) => (await db.bar.aggregate({ where: { symbol }, _max: { ts: true } }))._max.ts!.toISOString().slice(0, 10);
    const minutes = (m: number) => new Date(NOW.getTime() + m * 60_000);

    it.each([["a day", "2026-12-03", "2026-11-19"], ["two weeks", "2026-11-20", "2026-11-06"], ["months", "2026-07-01", "2026-06-17"]])(
      "is brought up to date on the next tick, alone and with no gap: %s behind", async (_name, last, from) => {
        const tick = await withOld(last);
        const { provider, asked } = recording();
        expect((await tick(db, provider, minutes(1), new Map())).map((r) => [r.kind, r.status])).toEqual([["bars", "ok"]]);
        expect(asked).toEqual([{ symbols: ["OLD"], from }]);
        expect(await newest("OLD")).toBe(await newest("SPY"));
        const days = (await db.bar.findMany({ where: { symbol: "OLD" }, orderBy: { ts: "asc" } })).map((b) => b.ts.getTime());
        expect(Math.max(...days.slice(1).map((t, i) => t - days[i]))).toBeLessThanOrEqual(3 * DAY); // weekends only
        expect(await tick(db, provider, minutes(2), new Map())).toEqual([]);
      });

    it("isn't fetched when it's already up to date", async () => {
      const tick = await withOld("2026-12-04");
      const { provider, asked } = recording();
      expect(await tick(db, provider, minutes(1), new Map())).toEqual([]);
      expect(asked).toEqual([]);
    });

    it("goes back years when another new stock has no prices at all", async () => {
      const tick = await withOld("2026-12-01");
      await db.symbol.create({ data: { symbol: "NEW", onWatchlist: true } });
      const { provider, asked } = recording();
      await tick(db, provider, minutes(1), new Map());
      expect(asked).toEqual([{ symbols: expect.arrayContaining(["NEW", "OLD"]), from: "2023-12-05" }]);
      expect(asked[0].symbols).toHaveLength(2);
    });

    it("is asked for once if it never catches up, then again after leaving the list", async () => {
      const tick = await withOld("2026-11-20");
      const { provider, asked } = recording({ through: "2026-11-20" }); // stopped trading
      const tried = new Set<string>();
      for (const m of [1, 2, 10, 20]) await tick(db, provider, minutes(m), new Map(), tried);
      expect(asked).toHaveLength(1);
      expect([...tried]).toEqual(["OLD"]);

      await db.symbol.update({ where: { symbol: "OLD" }, data: { onWatchlist: false } });
      await tick(db, provider, minutes(21), new Map(), tried);
      expect([...tried]).toEqual([]);
      await db.symbol.update({ where: { symbol: "OLD" }, data: { onWatchlist: true } });
      await tick(db, provider, minutes(22), new Map(), tried);
      expect(asked).toHaveLength(2);
    });

    it("isn't fetched further back because of another stock that was already asked about", async () => {
      const tick = await withOld("2026-12-01");
      await db.symbol.create({ data: { symbol: "NODATA", onWatchlist: true } });
      const { provider, asked } = recording();
      await tick(db, provider, minutes(1), new Map(), new Set(["NODATA"]));
      expect(asked).toEqual([{ symbols: ["OLD"], from: "2026-11-17" }]);
    });

    it("is tried again after a failed fetch, once the wait is over", async () => {
      const { RETRY_AFTER_MS } = await import("@/lib/worker/tick");
      const tick = await withOld("2026-12-01");
      const { provider, asked } = recording({ fail: "down" });
      const attempts = new Map(), tried = new Set<string>();
      expect((await tick(db, provider, minutes(1), attempts, tried)).map((r) => r.status)).toEqual(["failed"]);
      expect([...tried]).toEqual([]);
      await tick(db, provider, minutes(2), attempts, tried);
      expect(asked).toHaveLength(1);
      await tick(db, provider, new Date(minutes(1).getTime() + RETRY_AFTER_MS), attempts, tried);
      expect(asked).toHaveLength(2);
    });

    it("waits for SPY's own prices before calling any stock behind", async () => {
      const tick = await withOld("2026-12-01");
      await db.bar.deleteMany({ where: { symbol: "SPY" } });
      const { provider, asked } = recording();
      await tick(db, provider, minutes(1), new Map());
      expect(asked.map((a) => a.symbols)).toEqual([["SPY"]]);
      await tick(db, provider, minutes(2), new Map());
      expect(asked.map((a) => a.symbols)).toEqual([["SPY"], ["OLD"]]);
    });

    it("is covered by a scheduled fetch due at the same moment, however long the gap", async () => {
      const tick = await withOld("2026-10-01");
      await db.ingestRun.deleteMany({ where: { kind: "bars" } });
      const { provider, asked } = recording();
      const results = await tick(db, provider, minutes(1), new Map());
      expect(results.filter((r) => r.kind === "bars")).toHaveLength(1);
      expect(asked).toHaveLength(1);
      expect([...asked[0].symbols].sort()).toEqual(["AAA", "BBB", "OLD", "SPY"]);
      expect(asked[0].from).toBe("2026-09-17");
      expect(await newest("OLD")).toBe("2026-12-04");
    });

    it("leaves an ordinary scheduled fetch at two weeks, and reaches back over a long worker stop", async () => {
      const { tick } = await import("@/lib/worker/tick");
      await tick(db, recording().provider, NOW, new Map());
      const monday = new Date("2026-12-07T22:00:00Z");
      const { provider, asked } = recording({ now: monday });
      await tick(db, provider, monday, new Map());
      expect(asked).toEqual([{ symbols: expect.arrayContaining(["AAA", "BBB", "SPY"]), from: "2026-11-20" }]);

      const january = new Date("2027-01-11T22:00:00Z");
      const later = recording({ now: january });
      await tick(db, later.provider, january, new Map());
      expect(later.asked[0].from).toBe("2026-11-23"); // 14 days before the last stored bar, not before today
    });
  });

  it("waits longer after each failure in a row, up to an hour, and resets on success", async () => {
    const { tick, retryAfterMs } = await import("@/lib/worker/tick");
    expect([1, 2, 3, 4, 5, 6].map((n) => retryAfterMs(n) / 60_000)).toEqual([5, 10, 20, 40, 60, 60]);

    const failing = stub({ fail: "down" });
    const attempts = new Map();
    const min = (m: number) => new Date(NOW.getTime() + m * 60_000);
    expect(await tick(db, failing, NOW, attempts)).toHaveLength(4); // 1st failure
    expect(await tick(db, failing, min(5), attempts)).toHaveLength(4); // 2nd, 5 min later
    expect(await tick(db, failing, min(14), attempts)).toEqual([]); // waits 10 min now
    expect(await tick(db, failing, min(15), attempts)).toHaveLength(4); // 3rd

    const fake = new FakeProvider({ seed: 1, now: () => min(35) });
    expect((await tick(db, fake, min(35), attempts)).every((r) => r.status === "ok")).toBe(true);
    expect([...attempts.values()].every((a) => a.failures === 0)).toBe(true);
  });

  it("stops the tick's other Robinhood jobs when the server isn't connected", async () => {
    const { tick, NOT_CONNECTED } = await import("@/lib/worker/tick");
    const offline = stub({ fail: `${NOT_CONNECTED}, so the robinhood-trading server is most likely not connected.` });
    const attempts = new Map();
    const results = await tick(db, offline, NOW, attempts);
    expect(results.map((r) => [r.kind, r.status])).toEqual([["bars", "failed"]]);
    // The skipped jobs back off as if they had failed too.
    expect(attempts.get("quotes")).toEqual({ at: NOW.getTime(), failures: 1 });
    expect(attempts.get("portfolio")).toEqual({ at: NOW.getTime(), failures: 1 });
    expect(attempts.get("earnings")).toEqual({ at: NOW.getTime(), failures: 1 });
  });

  it("asks the provider to fetch quotes and the portfolio together when both are due", async () => {
    const { tick } = await import("@/lib/worker/tick");
    const fake = new FakeProvider({ seed: 1, now: () => NOW });
    let combined = 0;
    const provider: MarketDataProvider = {
      name: "fake",
      getDailyBars: (symbols, range) => fake.getDailyBars(symbols, range),
      getQuotes: (symbols) => fake.getQuotes(symbols),
      getPortfolio: () => fake.getPortfolio(),
      combineNextQuotesWithPortfolio: () => void combined++,
    };
    await tick(db, provider, NOW, new Map());
    expect(combined).toBe(1);
  });

  it("matches the bridge's not-connected error", async () => {
    const { NOT_CONNECTED } = await import("@/lib/worker/tick");
    const { bridgeRead } = await import("@/lib/broker/cli-bridge");
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-tick-"));
    const scenario = path.join(dir, "scenario.json");
    writeFileSync(scenario, JSON.stringify({ calls: [] }));
    const previous = process.env.FAKE_CLAUDE_SCENARIO;
    process.env.FAKE_CLAUDE_SCENARIO = scenario;
    try {
      await expect(
        bridgeRead([{ tool: "get_equity_quotes", input: { symbols: "AAA" } }], {
          command: [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")],
          attempts: 1,
        }),
      ).rejects.toThrow(new RegExp("^" + NOT_CONNECTED));
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
      else process.env.FAKE_CLAUDE_SCENARIO = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
