import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_V2, WATCHLIST_ADDED } from "@/lib/research/universe";
import { testDb } from "./helpers/db";

// Adding and removing on Markets, against a real (temporary) database.

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), db: {} as Record<string, unknown> };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.db; } }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { addSymbols, removeSymbol } from "@/app/markets/actions";

const { db, close } = testDb();
mocks.db = db as unknown as Record<string, unknown>;
afterAll(close);
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.assertSession.mockResolvedValue(undefined);
  await db.symbol.deleteMany(); await db.stockThemeChange.deleteMany();
});

const add = (symbols: string) => { const f = new FormData(); f.set("symbols", symbols); return addSymbols(null, f); };
const watched = () => db.symbol.count({ where: { onWatchlist: true } });
const fill = (n: number) => db.symbol.createMany({ data: Array.from({ length: n }, (_, i) => ({ symbol: `F${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, onWatchlist: true })) });

describe("adding on Markets", () => {
  it("takes all 20 new stocks in one go", async () => {
    const text = WATCHLIST_ADDED.join(" ");
    expect(text.length).toBeLessThanOrEqual(200);
    // They all have a theme already, so it says nothing about one.
    expect(await add(text)).toEqual({ ok: true, message: `Added ${WATCHLIST_ADDED.join(", ")}. Prices arrive on the worker's next run.` });
    expect(await watched()).toBe(20);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("refuses a held-back stock and says why", async () => {
    expect(await add(TEST_V2[0].toLowerCase())).toEqual({ ok: false, message: `${TEST_V2[0]} can't be added: Dawn keeps it unseen for a later research test.` });
    expect(await watched()).toBe(0);
  });

  it("adds the allowed ones and explains the rest", async () => {
    const result = await add(`FICTA ${TEST_V2[1]} 12AB`);
    expect(result?.ok).toBe(true);
    expect(result?.message).toBe(`Added FICTA. Prices arrive on the worker's next run. FICTA has no stock theme yet. Dawn can't buy it until you set one in Settings. ${TEST_V2[1]} can't be added: Dawn keeps it unseen for a later research test. Skipped 12AB: not a symbol.`);
    expect(await watched()).toBe(1);
  });

  it("fills up to 50 and refuses the 51st without a refresh", async () => {
    await fill(49);
    expect(await add("FICTA")).toMatchObject({ ok: true });
    mocks.refresh.mockClear();
    expect(await add("FICTB")).toEqual({ ok: false, message: "The watchlist holds up to 50 symbols. Nothing was added." });
    expect(await watched()).toBe(50);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("changes nothing without a session", async () => {
    mocks.assertSession.mockRejectedValue(new mocks.SessionError("Open Dawn again."));
    expect(await add("FICTA")).toEqual({ ok: false, message: "Open Dawn again." });
    const f = new FormData(); f.set("symbol", "FICTA");
    expect(await removeSymbol(null, f)).toEqual({ ok: false, message: "Open Dawn again." });
    expect(await watched()).toBe(0);
  });

  it.each(["", "   ", "x".repeat(201), "12AB $$"])("refuses %j", async (text) => {
    expect((await add(text))?.ok).toBe(false);
    expect(await watched()).toBe(0);
  });
});
