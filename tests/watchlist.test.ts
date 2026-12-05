import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { addToWatchlist, listWatchlist, normalizeSymbols, removeFromWatchlist } from "@/lib/watchlist";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

beforeEach(async () => {
  await db.bar.deleteMany();
  await db.symbol.deleteMany();
});

describe("watchlist", () => {
  it("upper-cases, splits on commas and spaces, drops duplicates, and rejects non-symbols", () => {
    expect(normalizeSymbols(["spy,qqq", " brk.b ", "SPY", "12AB", "TOOLONGSYMBOL", "a-b"])).toEqual({
      valid: ["SPY", "QQQ", "BRK.B"],
      invalid: ["12AB", "TOOLONGSYMBOL", "a-b"],
    });
  });

  it("adds, re-adds, and reports what changed", async () => {
    expect(await addToWatchlist(db, ["spy", "QQQ"])).toEqual({ changed: ["SPY", "QQQ"], unchanged: [], invalid: [] });
    expect(await addToWatchlist(db, ["SPY", "AAPL"])).toEqual({ changed: ["AAPL"], unchanged: ["SPY"], invalid: [] });
    expect((await listWatchlist(db)).map((r) => r.symbol)).toEqual(["AAPL", "QQQ", "SPY"]);
  });

  it("removing keeps the symbol's data and can be undone", async () => {
    await addToWatchlist(db, ["SPY"]);
    await db.bar.create({
      data: { symbol: "SPY", interval: "day", ts: new Date("2026-12-03T00:00:00Z"), open: 1, high: 1, low: 1, close: 1, volume: 1, fetchedAt: new Date() },
    });
    expect(await removeFromWatchlist(db, ["spy", "NOPE"])).toEqual({ changed: ["SPY"], unchanged: ["NOPE"], invalid: [] });
    expect(await listWatchlist(db)).toEqual([]);
    expect(await db.bar.count()).toBe(1);

    await addToWatchlist(db, ["SPY"]);
    expect(await listWatchlist(db)).toEqual([{ symbol: "SPY", bars: 1, lastBar: new Date("2026-12-03T00:00:00Z") }]);
  });

  it("brings back a symbol the ingest added as off-list", async () => {
    await db.symbol.create({ data: { symbol: "HELD", onWatchlist: false } });
    expect((await addToWatchlist(db, ["HELD"])).changed).toEqual(["HELD"]);
  });
});
