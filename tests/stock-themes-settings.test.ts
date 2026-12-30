// The Stock themes panel in Settings and its two actions, against a real test
// database. The session check and page refresh are mocked. Every PIN, account
// and change is made up.

import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), holder: { db: null as unknown } };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.holder.db; } }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
vi.mock("next/server", () => ({ connection: async () => undefined }));
import { cancelPendingTheme, saveStockThemes } from "@/app/settings/actions";
import { StockThemes } from "@/app/settings/StockThemes";
import { setFirstPin } from "@/lib/security/pin";
import { loadThemeChanges, loadThemes } from "@/lib/stock-themes/store";
import { testDb } from "./helpers/db";
import { NOW, PIN } from "./helpers/picks";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);
const OPEN = new Date("2027-01-06T14:30:00Z"); // Wed 9:30 AM ET

const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const save = (values: Record<string, string>) => saveStockThemes(null, form(values));
const reload = { ok: false, message: "Nothing saved. Reload the page and try again." };

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.assertSession.mockResolvedValue(undefined);
  await db.stockThemeChange.deleteMany(); await db.riskLimitChange.deleteMany(); await db.portfolioSnapshot.deleteMany(); await db.symbol.deleteMany();
  await db.pinCredential.deleteMany(); await db.securityEvent.deleteMany();
  await db.symbol.createMany({ data: ["NVDA", "KO", "FICTA", "FICTB"].map((symbol) => ({ symbol })) });
});
afterEach(() => { vi.useRealTimers(); });

describe("saving themes", () => {
  it("sets a first theme at once with no PIN, even before one is set", async () => {
    expect(await save({ "theme:FICTA": "energy", "theme:FICTB": "", "theme:NVDA": "ai-chips" })).toEqual({ ok: true, message: "Saved. In effect now: FICTA is in Energy." });
    expect((await loadThemes(db, NOW)).get("FICTA")).toBe("energy");
    expect(await loadThemeChanges(db)).toHaveLength(1);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("refuses a move until a PIN is set, and without the right one", async () => {
    expect((await save({ "theme:NVDA": "other", pin: PIN }))?.message).toMatch(/^Nothing saved\. Set a PIN first/);
    await setFirstPin(db, PIN, NOW);
    expect((await save({ "theme:NVDA": "other" }))?.ok).toBe(false);
    expect((await save({ "theme:NVDA": "other", pin: "999999" }))?.message).toMatch(/^Nothing saved\. Wrong PIN\. 4 tries left/);
    expect((await db.pinCredential.findUniqueOrThrow({ where: { id: 1 } })).failedAttempts).toBe(1);
    expect(await loadThemeChanges(db)).toEqual([]);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("saves neither when a first theme and a move come together without the PIN", async () => {
    await setFirstPin(db, PIN, NOW);
    expect((await save({ "theme:FICTA": "energy", "theme:NVDA": "other" }))?.ok).toBe(false);
    expect(await loadThemeChanges(db)).toEqual([]);
  });

  it("moves a stock at the next open with the PIN", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await save({ "theme:NVDA": "other", "theme:FICTA": "energy", pin: PIN })).toEqual({
      ok: true, message: "Saved. In effect now: FICTA is in Energy. From Wed, Jan 6, 9:30 AM ET: NVDA is in Other.",
    });
    expect((await loadThemes(db, new Date(OPEN.getTime() - 1))).get("NVDA")).toBe("ai-chips");
    expect((await loadThemes(db, OPEN)).get("NVDA")).toBe("other");
  });

  it("can't take a theme away, which would skip the PIN the next time", async () => {
    expect(await save({ "theme:NVDA": "" })).toEqual({ ok: true, message: "No change." });
    expect((await loadThemes(db, OPEN)).get("NVDA")).toBe("ai-chips");
  });

  it.each([
    ["a theme that doesn't exist", { "theme:FICTA": "crypto" }],
    ["a stock that's neither watched nor held", { "theme:ZZZZ": "energy" }],
    ["no stock at all", { "theme:": "energy" }],
    ["a good one next to a bad one", { "theme:FICTB": "energy", "theme:FICTA": "Energy" }],
  ] as [string, Record<string, string>][])("saves nothing for %s", async (_, values) => {
    expect(await save(values)).toEqual(reload);
    expect(await loadThemeChanges(db)).toEqual([]);
  });

  it("refuses a file in place of a theme", async () => {
    const f = new FormData();
    f.set("theme:FICTA", new File(["energy"], "energy"));
    expect(await saveStockThemes(null, f)).toEqual(reload);
  });

  it("saves nothing when another save gets there first", async () => {
    const results = await Promise.all([save({ "theme:FICTA": "energy" }), save({ "theme:FICTA": "health" })]);
    expect(results.filter((r) => r?.ok)).toHaveLength(1);
    expect(await loadThemeChanges(db)).toHaveLength(1);
  });
});

describe("cancelling", () => {
  it("cancels a waiting move with no PIN, once", async () => {
    await setFirstPin(db, PIN, NOW);
    await save({ "theme:NVDA": "other", pin: PIN });
    const [{ id }] = await loadThemeChanges(db);
    expect(await cancelPendingTheme(null, form({ id: String(id) }))).toEqual({ ok: true, message: "Cancelled. The stock keeps its current theme." });
    expect(await cancelPendingTheme(null, form({ id: String(id) }))).toEqual({ ok: false, message: "That change isn't pending any more." });
    expect((await loadThemes(db, OPEN)).get("NVDA")).toBe("ai-chips");
  });

  it.each(["", "abc", "-1", "1.5"])("refuses the id %j", async (id) => {
    expect(await cancelPendingTheme(null, form({ id }))).toEqual({ ok: false, message: "That change couldn't be found." });
  });
});

it("both actions refuse without a session and change nothing", async () => {
  await db.stockThemeChange.create({ data: { symbol: "NVDA", newTheme: "other", requestedAt: NOW, effectiveAt: OPEN } });
  const [{ id }] = await loadThemeChanges(db);
  mocks.assertSession.mockRejectedValue(new mocks.SessionError("Open Dawn again."));
  const denied = { ok: false, message: "Open Dawn again." };
  expect(await save({ "theme:FICTA": "energy" })).toEqual(denied);
  expect(await cancelPendingTheme(null, form({ id: String(id) }))).toEqual(denied);
  expect(await loadThemeChanges(db)).toMatchObject([{ id, cancelledAt: null }]);
});

describe("the panel", () => {
  const html = async () => renderToStaticMarkup(await StockThemes());
  const group = (page: string, name: string) => page.split("<details").find((f) => f.includes(`font-medium">${name}</span>`)) ?? "";
  const hold = (positions: { symbol: string; quantity: number; marketValue: number }[]) =>
    db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1000, cash: 0, buyingPower: 0, positions: { create: positions } } });

  it("groups the stocks by theme, those without one first, and leaves out empty themes", async () => {
    const page = await html();
    expect(group(page, "No theme yet")).toContain("Dawn can&#x27;t buy these until you set one");
    expect(group(page, "No theme yet")).toMatch(/FICTA[\s\S]*FICTB/);
    expect(group(page, "AI and chips")).toContain('name="theme:NVDA"');
    expect(page.indexOf("No theme yet")).toBeLessThan(page.indexOf("AI and chips"));
    expect(group(page, "Cars")).toBe("");
    expect(page).toContain("every stock is where Dawn&#x27;s starting list puts it");
  });

  it("offers no empty choice for a stock that has a theme", async () => {
    const page = await html();
    expect(group(page, "AI and chips")).not.toContain("Choose a theme");
    expect(group(page, "No theme yet").match(/Choose a theme/g)).toHaveLength(2);
  });

  it("shows each theme's share, and marks one over the limit with what has no theme counted in", async () => {
    await hold([{ symbol: "NVDA", quantity: 1, marketValue: 450 }, { symbol: "KO", quantity: 1, marketValue: 100 }, { symbol: "HELDX", quantity: 1, marketValue: 50 }]);
    expect(group(await html(), "AI and chips")).toMatch(/text-muted-foreground"><span>45% of the account/); // 45 + 5 is exactly the limit
    await db.position.updateMany({ where: { symbol: "NVDA" }, data: { marketValue: 450.01 } });
    const page = await html();
    expect(group(page, "AI and chips")).toMatch(/text-loss">45\.01% of the account/);
    expect(group(page, "Everyday spending")).toMatch(/text-muted-foreground"><span>10% of the account/);
    expect(group(page, "No theme yet")).toContain("5% of the account, counted toward every theme");
    expect(group(page, "No theme yet")).toContain("HELDX"); // held, not watched
  });

  // React resets a form sent with `action`, which put these menus back to other
  // themes than the ones chosen, so the next save moved the wrong stock.
  it("doesn't send the menus with a form that React resets", async () => {
    const forms = (await html()).split("<form").slice(1);
    const menus = forms.filter((f) => f.includes("<select"));
    expect(menus).toHaveLength(1);
    expect(menus[0].slice(0, menus[0].indexOf(">"))).not.toContain("action=");
  });

  it("shows a waiting move with its cancel button, and the log", async () => {
    await db.stockThemeChange.create({ data: { symbol: "NVDA", oldTheme: "ai-chips", newTheme: "other", requestedAt: NOW, effectiveAt: OPEN } });
    const page = await html();
    expect(group(page, "AI and chips")).toContain("Pending: Other from Wed, Jan 6, 9:30 AM ET");
    expect(page).toContain('aria-label="Cancel the pending theme change for NVDA"');
    expect(page).toContain("NVDA: AI and chips → Other");
  });

  it("has something to say before there are stocks or an account reading", async () => {
    expect(group(await html(), "AI and chips")).toContain("No account reading yet");
    await db.symbol.deleteMany();
    expect(await html()).toContain("No watched or held stocks yet");
  });
});
