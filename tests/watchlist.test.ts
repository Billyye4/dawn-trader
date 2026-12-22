import { spawnSync } from "node:child_process";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CHECK_STOCKS, EXAMINED, LEARN_V2, TEST_V2, WATCHLIST_ADDED } from "@/lib/research/universe";
import { addToWatchlist, heldBackText, listWatchlist, MAX_WATCHLIST, normalizeSymbols, removeFromWatchlist } from "@/lib/watchlist";
import { testDb } from "./helpers/db";

const { db, file, close } = testDb();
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
    expect(await addToWatchlist(db, ["spy", "QQQ"])).toEqual({ changed: ["SPY", "QQQ"], unchanged: [], invalid: [], heldBack: [], full: false });
    expect(await addToWatchlist(db, ["SPY", "AAPL"])).toEqual({ changed: ["AAPL"], unchanged: ["SPY"], invalid: [], heldBack: [], full: false });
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

const onList = async () => (await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } })).map((s) => s.symbol).sort();
const made = (n: number) => Array.from({ length: n }, (_, i) => `FIC${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);

describe("stocks held back for research", () => {
  it("refuses all 75, in any case, and writes nothing", async () => {
    const result = await addToWatchlist(db, TEST_V2.map((s) => s.toLowerCase()));
    expect(result).toEqual({ changed: [], unchanged: [], invalid: [], heldBack: [...TEST_V2], full: false });
    expect(result.heldBack).toHaveLength(75);
    expect(await db.symbol.count()).toBe(0);
  });

  it("still adds the allowed ones they were mixed with", async () => {
    expect(await addToWatchlist(db, [TEST_V2[3], "FICTA", "12AB"])).toMatchObject({ changed: ["FICTA"], heldBack: [TEST_V2[3]], invalid: ["12AB"] });
    expect(await onList()).toEqual(["FICTA"]);
  });

  it("refuses one whose research prices are already stored, and leaves it off the list", async () => {
    await db.symbol.create({ data: { symbol: TEST_V2[0], onWatchlist: false } });
    expect((await addToWatchlist(db, [TEST_V2[0]])).heldBack).toEqual([TEST_V2[0]]);
    expect(await onList()).toEqual([]);
  });

  it("don't use up room under the limit", async () => {
    await addToWatchlist(db, made(MAX_WATCHLIST - 1));
    expect(await addToWatchlist(db, [...TEST_V2.slice(0, 5), "FICTA"])).toMatchObject({ changed: ["FICTA"], full: false });
  });

  it("says why, for one and for several", () => {
    expect(heldBackText(["AAA"])).toBe("AAA can't be added: Dawn keeps it unseen for a later research test.");
    expect(heldBackText(["AAA", "BBB"])).toBe("AAA, BBB can't be added: Dawn keeps them unseen for a later research test.");
  });
});

describe("the 20 added stocks", () => {
  it("are the first 20 of the learn list, none held back or already watched, and all can be added", async () => {
    expect(WATCHLIST_ADDED).toEqual(LEARN_V2.slice(0, 20));
    expect(WATCHLIST_ADDED.filter((s) => TEST_V2.includes(s) || EXAMINED.includes(s))).toEqual([]);
    expect(await addToWatchlist(db, [...EXAMINED])).toMatchObject({ heldBack: [], full: false });
    expect((await addToWatchlist(db, [...WATCHLIST_ADDED])).changed).toEqual([...WATCHLIST_ADDED]);
    expect(await onList()).toEqual([...CHECK_STOCKS].sort());
    expect(new Set(CHECK_STOCKS).size).toBe(30);
    expect([Object.isFrozen(WATCHLIST_ADDED), Object.isFrozen(CHECK_STOCKS)]).toEqual([true, true]);
  });
});

describe("the size limit", () => {
  it("takes exactly 50, then adds nothing at all", async () => {
    expect((await addToWatchlist(db, made(MAX_WATCHLIST))).changed).toHaveLength(50);
    expect(await addToWatchlist(db, ["FICTA"])).toEqual({ changed: [], unchanged: [], invalid: [], heldBack: [], full: true });
    expect(await onList()).toHaveLength(50);
  });

  it("refuses the whole request when only part of it would fit", async () => {
    await addToWatchlist(db, made(MAX_WATCHLIST - 1));
    expect(await addToWatchlist(db, ["FICTA", "FICTB"])).toMatchObject({ changed: [], full: true });
    expect(await onList()).toHaveLength(49);
  });

  it("doesn't count a stock already on the list twice", async () => {
    await addToWatchlist(db, made(MAX_WATCHLIST - 1));
    expect(await addToWatchlist(db, [...made(3), "FICTA"])).toMatchObject({ changed: ["FICTA"], unchanged: made(3), full: false });
    expect(await addToWatchlist(db, made(3))).toMatchObject({ changed: [], unchanged: made(3), full: false });
  });

  it("makes room again when one is removed, and ignores stocks that aren't watched", async () => {
    await db.symbol.createMany({ data: LEARN_V2.map((symbol) => ({ symbol, onWatchlist: false })) });
    await addToWatchlist(db, made(MAX_WATCHLIST));
    await removeFromWatchlist(db, [made(1)[0]]);
    expect((await addToWatchlist(db, [LEARN_V2[0]])).changed).toEqual([LEARN_V2[0]]);
  });
});

describe("npm run watchlist", { timeout: 60_000 }, () => {
  // Its own temporary database: the address is passed in, so .env's is never read.
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/watchlist.ts", ...args], {
      encoding: "utf8", env: { ...process.env, DATABASE_URL: `file:${file}` },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it("adds the 20, and refuses a held-back stock with the reason and a failing exit code", async () => {
    const ok = run("add", ...WATCHLIST_ADDED);
    expect(ok.out).toContain(`Added: ${WATCHLIST_ADDED.join(", ")}`);
    expect(ok.code).toBe(0);
    const held = run("add", TEST_V2[0].toLowerCase());
    expect(held.out).toContain(heldBackText([TEST_V2[0]]));
    expect(held.out).not.toContain("Added");
    expect(held.code).toBe(1);
    expect(await onList()).toEqual([...WATCHLIST_ADDED].sort());
  });

  it("stops at the limit, which it used to skip, and still removes", async () => {
    await addToWatchlist(db, made(MAX_WATCHLIST));
    const full = run("add", "FICTA");
    expect(full.out).toContain("The watchlist holds up to 50 symbols. Nothing was added.");
    expect(full.code).toBe(1);
    const removed = run("remove", made(1)[0]);
    expect(removed.out).toContain(`Removed: ${made(1)[0]}`);
    expect(removed.code).toBe(0);
    expect(await onList()).toHaveLength(49);
  });
});
