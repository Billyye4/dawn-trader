import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { BarInput, DateRange, MarketDataProvider } from "@/lib/ingest/types";
import { groupActivity } from "@/lib/dashboard/today";
import { CHUNK, chunks, fetchResearchHistory, HISTORY_DAYS, loadSeries, needsHistory } from "@/lib/research/fetch";
import { dueJobs } from "@/lib/worker/schedule";
import { NOT_CONNECTED } from "@/lib/worker/tick";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const DAY = 86_400_000;
const NOW = new Date("2026-12-19T15:00:00Z"); // Saturday, 10 AM ET

/** Weekday bars for `symbol` from `from` to `to`, made up. */
function makeBars(symbol: string, from: Date, to: Date): BarInput[] {
  const out: BarInput[] = [];
  for (let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); t <= to.getTime(); t += DAY) {
    const d = new Date(t).getUTCDay();
    if (d === 0 || d === 6) continue;
    out.push({ symbol, interval: "day", ts: new Date(t), open: 100, high: 101, low: 99, close: 100.5, volume: 1000 });
  }
  return out;
}

/** Records each call's symbols; fails for any symbol in `failFor`. */
function provider(opts: { failFor?: string[]; offline?: boolean } = {}) {
  const calls: string[][] = [];
  const p: MarketDataProvider = {
    name: "stub",
    getDailyBars: async (symbols: string[], range: DateRange) => {
      calls.push(symbols);
      if (opts.offline) throw new Error(`${NOT_CONNECTED}, so the server is most likely not connected.`);
      if (symbols.some((s) => opts.failFor?.includes(s))) throw new Error("upstream error");
      // Only the first and last few days of the range: enough to show how far back
      // it reached, without writing 5 years of rows per symbol (slow on CI).
      return symbols.flatMap((s) => [
        ...makeBars(s, range.from, new Date(range.from.getTime() + 4 * DAY)),
        ...makeBars(s, new Date(range.to.getTime() - 4 * DAY), range.to),
      ]);
    },
    getQuotes: async () => [],
    getPortfolio: async () => { throw new Error("not used"); },
  };
  return { p, calls };
}

beforeEach(async () => {
  await db.bar.deleteMany();
  await db.ingestRun.deleteMany();
  await db.symbol.deleteMany();
});

describe("chunks", () => {
  it("splits into runs of 10, the last one shorter", () => {
    const sizes = chunks(Array.from({ length: 51 }, (_, i) => i)).map((c) => c.length);
    expect(CHUNK).toBe(10);
    expect(sizes).toEqual([10, 10, 10, 10, 10, 1]);
    expect(chunks([])).toEqual([]);
    expect(chunks([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });

  it("rejects a size that isn't a positive integer", () => {
    expect(() => chunks([1], 0)).toThrow();
    expect(() => chunks([1], 2.5)).toThrow();
  });
});

describe("needsHistory", () => {
  const save = async (symbol: string, from: Date, to: Date) => {
    await db.symbol.create({ data: { symbol, onWatchlist: false } });
    await db.bar.createMany({ data: makeBars(symbol, from, to).map((b) => ({ ...b, fetchedAt: NOW })) });
  };

  it("asks for symbols with no bars, history that starts late, or history that's stale", async () => {
    const fiveYearsAgo = new Date(NOW.getTime() - HISTORY_DAYS * DAY);
    await save("FULL", fiveYearsAgo, new Date(NOW.getTime() - 1 * DAY));
    await save("LATE", new Date(NOW.getTime() - 3 * 365 * DAY), new Date(NOW.getTime() - 1 * DAY));
    await save("STALE", fiveYearsAgo, new Date(NOW.getTime() - 30 * DAY));
    expect(await needsHistory(db, ["FULL", "LATE", "STALE", "NONE"], NOW)).toEqual(["LATE", "STALE", "NONE"]);
  });
});

describe("fetchResearchHistory", () => {
  const symbols = Array.from({ length: 23 }, (_, i) => `R${String(i).padStart(2, "0")}`);

  it("fetches 5 years, 10 symbols per run, recorded as research history", async () => {
    const { p, calls } = provider();
    const results = await fetchResearchHistory(db, p, NOW, symbols);
    expect(calls.map((c) => c.length)).toEqual([10, 10, 3]);
    expect(results.every((r) => r.result?.status === "ok")).toBe(true);
    const runs = await db.ingestRun.findMany();
    expect(runs.map((r) => r.kind)).toEqual(["research-bars", "research-bars", "research-bars"]);
    const first = await db.bar.findFirst({ where: { symbol: "R00" }, orderBy: { ts: "asc" } });
    expect(NOW.getTime() - first!.ts.getTime()).toBeGreaterThan((HISTORY_DAYS - 5) * DAY);
  });

  it("never counts as the worker's bars run, so the watchlist's bars stay due", async () => {
    await fetchResearchHistory(db, provider().p, NOW, symbols);
    expect(await db.ingestRun.count({ where: { kind: "bars" } })).toBe(0);
    expect(dueJobs(NOW, { bars: null, quotes: NOW, portfolio: NOW, earnings: NOW })).toContain("bars");
  });

  it("adds new symbols off the watchlist and leaves watchlist symbols on it", async () => {
    await db.symbol.create({ data: { symbol: "R00", onWatchlist: true } });
    await fetchResearchHistory(db, provider().p, NOW, ["R00", "R01"]);
    const rows = await db.symbol.findMany({ orderBy: { symbol: "asc" } });
    expect(rows.map((r) => [r.symbol, r.onWatchlist])).toEqual([["R00", true], ["R01", false]]);
  });

  it("reports each chunk as it finishes, in order", async () => {
    const seen: string[] = [];
    const { p, calls } = provider();
    await fetchResearchHistory(db, p, NOW, symbols, (c) => seen.push(`${c.symbols[0]}:${calls.length}`));
    // Each report comes right after its own run, before the next run starts.
    expect(seen).toEqual(["R00:1", "R10:2", "R20:3"]);
  });

  it("reports skipped chunks too", async () => {
    const seen: boolean[] = [];
    await fetchResearchHistory(db, provider({ offline: true }).p, NOW, symbols, (c) => seen.push(c.skipped));
    expect(seen).toEqual([false, true, true]);
  });

  it("keeps going after a failed run", async () => {
    const { p, calls } = provider({ failFor: ["R12"] });
    const results = await fetchResearchHistory(db, p, NOW, symbols);
    expect(calls).toHaveLength(3);
    expect(results.map((r) => r.result?.status)).toEqual(["ok", "failed", "ok"]);
    expect(results[1].result?.error).toBe("upstream error");
    expect(await db.bar.count({ where: { symbol: "R12" } })).toBe(0);
    expect(await db.bar.count({ where: { symbol: "R22" } })).toBeGreaterThan(0);
  });

  it("stops starting runs once Robinhood isn't connected", async () => {
    const { p, calls } = provider({ offline: true });
    const results = await fetchResearchHistory(db, p, NOW, symbols);
    expect(calls).toHaveLength(1);
    expect(results.map((r) => r.skipped)).toEqual([false, true, true]);
    expect(results[0].result?.status).toBe("failed");
  });

  it("shows on Today as research history, not daily bars", async () => {
    await fetchResearchHistory(db, provider().p, NOW, ["R00"]);
    const runs = await db.ingestRun.findMany();
    const [item] = groupActivity(runs, 5);
    expect(item.title).toBe("Research history refreshed");
    expect(item.detail).toMatch(/bars saved/);
  });
});

describe("loadSeries", () => {
  it("returns completed bars only, oldest first, and an empty series for a missing symbol", async () => {
    await db.symbol.create({ data: { symbol: "R00", onWatchlist: false } });
    const friday = new Date("2026-12-18T00:00:00Z");
    // A bar dated "today" in ET must be left out; Friday's completed bar stays.
    const rows = makeBars("R00", new Date("2026-12-14T00:00:00Z"), friday);
    await db.bar.createMany({ data: rows.reverse().map((b) => ({ ...b, fetchedAt: NOW })) });
    const thursdayNow = new Date("2026-12-17T20:00:00Z"); // Thursday 3 PM ET
    const [s, missing] = await loadSeries(db, ["R00", "NOPE"], thursdayNow);
    expect(s.bars.map((b) => b.ts.toISOString().slice(0, 10))).toEqual(["2026-12-14", "2026-12-15", "2026-12-16"]);
    expect(missing).toEqual({ symbol: "NOPE", bars: [] });
  });
});

describe("unknown activity kinds", () => {
  it("are labelled by their kind instead of breaking Today", () => {
    const [item] = groupActivity([{ kind: "mystery", status: "ok", startedAt: NOW, detail: null }], 5);
    expect(item.title).toBe("mystery run ok");
  });
});
