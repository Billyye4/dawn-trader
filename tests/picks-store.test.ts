// Logging your own picks: what's refused, what can never be changed, and the
// page's Server Actions. Every symbol and note is made up.

import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), holder: { db: null as unknown } };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.holder.db; } }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { savePick, saveSale, undoPick } from "@/app/picks/actions";
import { MAX_EXTRA, NOTE_MAX, REASONS, SALE_REASONS } from "@/lib/picks/policy";
import * as store from "@/lib/picks/store";
import { logPick, sellPick, withdrawMyPick } from "@/lib/picks/store";
import { TEST_V2 } from "@/lib/research/universe";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);

const NOW = new Date("2027-01-05T17:30:00Z"); // Tue 12:30 PM ET
const CLOSE = new Date("2027-01-05T21:00:00Z");
const pick = (over: Partial<store.NewPick> = {}): store.NewPick => ({ symbol: "FICTA", reason: "news", note: "A made-up deal.", bought: true, ...over });
const only = async () => db.myPick.findFirstOrThrow({ orderBy: { id: "desc" } });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.assertSession.mockResolvedValue(undefined);
  await db.myPick.deleteMany(); await db.symbol.deleteMany();
  await db.symbol.createMany({ data: ["FICTA", "FICTB", "FICTC"].map((symbol) => ({ symbol })) });
  await db.symbol.createMany({ data: [{ symbol: "SPY", onWatchlist: true }, { symbol: "OFFLIST", onWatchlist: false }] });
});
afterEach(() => { vi.useRealTimers(); });

describe("logging a pick", () => {
  it("saves it with Dawn's own time and the watchlist of that moment, without itself or SPY", async () => {
    expect(await logPick(db, pick({ symbol: " ficta ", note: "  Why.  " }), NOW)).toEqual({ ok: true, message: "Saved your pick: FICTA." });
    expect(await only()).toMatchObject({ symbol: "FICTA", reason: "news", note: "Why.", bought: true, createdAt: NOW, watched: ["FICTB", "FICTC"], openKey: "FICTA", soldAt: null, withdrawnAt: null });
  });

  it("takes a stock that isn't watched, and doesn't add it to the watchlist", async () => {
    expect((await logPick(db, pick({ symbol: "NEWCO" }), NOW)).ok).toBe(true);
    expect(await db.symbol.findUnique({ where: { symbol: "NEWCO" } })).toBeNull();
    expect((await only()).watched).toEqual(["FICTA", "FICTB", "FICTC"]);
  });

  it.each([
    ["SPY", { symbol: "spy" }, /compared with/],
    ["a stock held back for research", { symbol: TEST_V2[0].toLowerCase() }, /unseen for a later research test/],
    ["no symbol", { symbol: "  " }, /one symbol/],
    ["two symbols", { symbol: "FICTA FICTB" }, /one symbol/],
    ["something that isn't a symbol", { symbol: "12AB" }, /one symbol/],
    ["a good symbol next to a bad one", { symbol: "FICTA 12AB" }, /one symbol/],
    ["an unknown reason", { reason: "hunch" }, /Choose a reason/],
    ["a reason that is only an object's own word", { reason: "toString" }, /Choose a reason/],
    ["an empty note", { note: " \n " }, /Write down why/],
    ["a note that's too long", { note: "x".repeat(NOTE_MAX + 1) }, /under 500/],
  ])("refuses %s and saves nothing", async (_name, over, message) => {
    const r = await logPick(db, pick(over), NOW);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(message);
    expect(await db.myPick.count()).toBe(0);
  });

  it("refuses every one of the 75 stocks held back", async () => {
    for (const symbol of TEST_V2) expect((await logPick(db, pick({ symbol }), NOW)).ok).toBe(false);
    expect(await db.myPick.count()).toBe(0);
  });

  it("takes a note exactly at the limit, and keeps HTML as plain text", async () => {
    expect((await logPick(db, pick({ note: "x".repeat(NOTE_MAX) }), NOW)).ok).toBe(true);
    const html = "<script>alert(1)</script>";
    expect((await logPick(db, pick({ symbol: "FICTB", note: html }), NOW)).ok).toBe(true);
    expect((await only()).note).toBe(html); // React escapes it when it's shown
    expect(readFileSync("src/app/picks/page.tsx", "utf8") + readFileSync("src/app/picks/PickForms.tsx", "utf8")).not.toContain("dangerouslySetInnerHTML");
  });

  it("keeps one open pick per stock, even for two clicks at once", async () => {
    const both = await Promise.all([logPick(db, pick(), NOW), logPick(db, pick({ note: "Again." }), NOW)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)!.message).toMatch(/already have an open pick for FICTA/);
    expect(await db.myPick.count()).toBe(1);
  });

  it("can pick a stock again after its sale or a withdrawal", async () => {
    await logPick(db, pick(), NOW);
    await sellPick(db, (await only()).id, "market", NOW);
    expect((await logPick(db, pick(), NOW)).ok).toBe(true);
    await withdrawMyPick(db, (await only()).id, NOW);
    expect((await logPick(db, pick(), NOW)).ok).toBe(true);
    expect(await db.myPick.count()).toBe(3);
  });

  it("follows a limited number of stocks outside the watchlist", async () => {
    const made = Array.from({ length: MAX_EXTRA }, (_, i) => `X${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
    await db.myPick.createMany({ data: made.map((symbol) => ({ symbol, reason: "other", note: "n", bought: false, watched: [], createdAt: NOW, openKey: symbol })) });
    expect((await logPick(db, pick({ symbol: "NEWCO" }), NOW)).message).toMatch(/up to 40 picked stocks/);
    expect((await logPick(db, pick({ symbol: "FICTA" }), NOW)).ok).toBe(true); // a watched one costs nothing extra
    await sellPick(db, (await db.myPick.findFirstOrThrow({ where: { symbol: made[0] } })).id, "other", NOW);
    expect((await logPick(db, pick({ symbol: made[0] }), NOW)).ok).toBe(true); // already followed
  });
});

describe("selling", () => {
  it("is saved once, with a reason, and the first answer stays", async () => {
    await logPick(db, pick(), NOW);
    const { id } = await only();
    expect((await sellPick(db, id, "because", NOW)).ok).toBe(false);
    expect((await only()).soldAt).toBeNull();
    const both = await Promise.all([sellPick(db, id, "trailing", NOW), sellPick(db, id, "market", CLOSE)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await only()).toMatchObject({ soldAt: NOW, saleReason: "trailing", openKey: null });
    expect((await sellPick(db, 999_999, "market", NOW)).ok).toBe(false);
  });
  it("refuses a withdrawn pick", async () => {
    await logPick(db, pick(), NOW);
    const { id } = await only();
    await withdrawMyPick(db, id, NOW);
    expect((await sellPick(db, id, "market", NOW)).ok).toBe(false);
    expect((await only()).soldAt).toBeNull();
  });
});

describe("withdrawing", () => {
  it("works until that day's close and not a moment later", async () => {
    await logPick(db, pick(), NOW);
    const { id } = await only();
    expect((await withdrawMyPick(db, id, CLOSE)).message).toMatch(/Scoring has started/);
    expect((await only()).withdrawnAt).toBeNull();
    const before = new Date(CLOSE.getTime() - 1);
    expect((await withdrawMyPick(db, id, before)).ok).toBe(true);
    expect(await only()).toMatchObject({ withdrawnAt: before, openKey: null });
    expect((await withdrawMyPick(db, id, before)).ok).toBe(false);
  });
  it("closes at 1 PM on a short day", async () => {
    await logPick(db, pick(), new Date("2027-11-26T15:00:00Z"));
    expect((await withdrawMyPick(db, (await only()).id, new Date("2027-11-26T18:00:00Z"))).ok).toBe(false);
  });
  it("refuses a sold pick and an unknown one", async () => {
    await logPick(db, pick(), NOW);
    const { id } = await only();
    await sellPick(db, id, "market", NOW);
    for (const at of [NOW, CLOSE]) expect(await withdrawMyPick(db, id, at)).toEqual({ ok: false, message: "That pick can't be changed. Reload the page." });
    expect((await withdrawMyPick(db, 999_999, NOW)).ok).toBe(false);
  });
});

it("has no way to edit or delete a pick", () => {
  expect(Object.keys(store).sort()).toEqual(["logPick", "sellPick", "withdrawMyPick"]);
  const code = readFileSync("src/lib/picks/store.ts", "utf8");
  expect(code).not.toMatch(/\.delete|deleteMany|upsert/);
  for (const [, data] of code.matchAll(/updateMany\(\{.*data: \{([^}]*)\}/g)) expect(data).not.toMatch(/symbol|note|createdAt|bought|watched/);
});

describe("the page's actions", () => {
  const form = (values: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(values)) f.set(k, v); return f; };
  const good = { symbol: "FICTA", reason: "fell", note: "Fell on made-up news." };

  it("log, sell and withdraw, then refresh the page", async () => {
    expect(await savePick(null, form({ ...good, bought: "on" }))).toMatchObject({ ok: true });
    expect(await only()).toMatchObject({ bought: true, createdAt: NOW });
    expect(await saveSale(null, form({ id: String((await only()).id), reason: "competitor" }))).toMatchObject({ ok: true });
    expect(await savePick(null, form(good))).toMatchObject({ ok: true });
    expect(await only()).toMatchObject({ bought: false });
    expect(await undoPick(null, form({ id: String((await only()).id) }))).toMatchObject({ ok: true });
    expect(mocks.refresh).toHaveBeenCalledTimes(4);
  });

  it("ignore a time sent with the form", async () => {
    await savePick(null, form({ ...good, createdAt: "2020-01-01T00:00:00Z", now: "2020-01-01" }));
    expect((await only()).createdAt).toEqual(NOW);
  });

  it("refuse without a session, before touching the database", async () => {
    await logPick(db, pick(), NOW);
    const { id } = await only();
    mocks.assertSession.mockRejectedValue(new mocks.SessionError("Your session has expired."));
    for (const act of [savePick, saveSale, undoPick]) {
      expect(await act(null, form({ ...good, symbol: "FICTB", id: String(id), reason: "market" }))).toEqual({ ok: false, message: "Your session has expired." });
    }
    expect(await db.myPick.count()).toBe(1);
    expect(await only()).toMatchObject({ openKey: "FICTA", soldAt: null, withdrawnAt: null });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("pass on an unexpected error instead of hiding it", async () => {
    mocks.assertSession.mockRejectedValue(new Error("broken"));
    await expect(savePick(null, form(good))).rejects.toThrow("broken");
  });

  it.each([{}, { ...good, bought: "yes" }, { symbol: "FICTA", reason: "news" }, { ...good, note: "x".repeat(5_001) }])("refuse a form with something missing or wrong (%#)", async (values) => {
    expect((await savePick(null, form(values as Record<string, string>)))!.ok).toBe(false);
    expect(await db.myPick.count()).toBe(0);
  });
  it.each(["", "0", "-1", "1.5", "abc", "1e400"])("refuse the id %j", async (id) => {
    expect((await saveSale(null, form({ id, reason: "market" })))!).toMatchObject({ ok: false, message: expect.stringMatching(/Something was missing/) });
    expect((await undoPick(null, form({ id })))!).toMatchObject({ ok: false, message: expect.stringMatching(/Something was missing/) });
  });
});

it("offers the reasons the plan lists", () => {
  expect(Object.keys(REASONS)).toEqual(["news", "earnings", "fell", "other"]);
  expect(Object.keys(SALE_REASONS)).toEqual(["trailing", "market", "company", "government", "competitor", "other"]);
});
