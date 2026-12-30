// Which theme each stock is in: the starting list, corrections and when they
// take effect, how much of the account each theme is, and the database. The
// accounts and changes are made up.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CHECK_STOCKS } from "@/lib/research/universe";
import { pendingThemes, planThemes, themesAt, themeShares, type ThemeChangeRow, type ThemeMap } from "@/lib/stock-themes/changes";
import { isStockTheme, STARTING_LIST, STARTING_THEMES, STOCK_THEMES, stockThemeName, type StockThemeId } from "@/lib/stock-themes/list";
import { cancelTheme, loadThemeChanges, loadThemes, missingThemeText, saveThemes, themedSymbols } from "@/lib/stock-themes/store";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await db.stockThemeChange.deleteMany(); await db.portfolioSnapshot.deleteMany(); await db.symbol.deleteMany(); });

const NOW = new Date("2027-01-05T17:30:00Z"); // Tue 12:30 PM ET
const OPEN = new Date("2027-01-06T14:30:00Z"); // Wed 9:30 AM ET
const later = (ms: number, from = NOW) => new Date(from.getTime() + ms);
const DAY = 86_400_000;

let id = 0;
const row = (symbol: string, newTheme: string, over: Partial<ThemeChangeRow> = {}): ThemeChangeRow =>
  ({ id: ++id, symbol, oldTheme: null, newTheme, requestedAt: later(-DAY), effectiveAt: later(-DAY), cancelledAt: null, ...over });
const want = (o: Record<string, StockThemeId>): ThemeMap => new Map(Object.entries(o));

describe("the starting list", () => {
  it("puts every watched stock in one theme, except ANT", () => {
    const listed = Object.values(STARTING_LIST).flat();
    expect(new Set(listed).size).toBe(listed.length);
    expect([...STARTING_THEMES.keys()].sort()).toEqual([...CHECK_STOCKS.filter((s) => s !== "ANT"), "SPY"].sort());
  });

  it("is the one that was agreed", () => {
    const by = (theme: string) => [...STARTING_THEMES].filter(([, t]) => t === theme).map(([s]) => s).sort().join(" ");
    expect(Object.fromEntries(STOCK_THEMES.map((t) => [t.name, by(t.id)]))).toEqual({
      "AI and chips": "AMD MRVL MU NVDA ORCL SNDK", "Big tech": "AAPL AMZN GOOGL META MSFT", Software: "CRM INTU", "Banks and payments": "AXP BAC GS WFC",
      Energy: "CVX XOM", "Everyday spending": "COST HD KO MCD PG PM WMT", Health: "LLY", Defense: "RTX", Cars: "TSLA", "Index funds": "SPY", Other: "",
    });
  });

  it("has unique ids and names, and knows no others", () => {
    expect(new Set(STOCK_THEMES.map((t) => t.id)).size).toBe(STOCK_THEMES.length);
    expect(new Set(STOCK_THEMES.map((t) => t.name)).size).toBe(STOCK_THEMES.length);
    for (const bad of ["", "AI and chips", "AI-CHIPS", " energy", "toString", "__proto__"]) expect(isStockTheme(bad)).toBe(false);
    expect(stockThemeName("banks")).toBe("Banks and payments");
  });
});

describe("the themes in force", () => {
  it("are the starting list, with each stock's latest correction", () => {
    expect(themesAt([], NOW)).toEqual(STARTING_THEMES);
    const themes = themesAt([row("TSLA", "other"), row("TSLA", "ai-chips"), row("FICTA", "energy")], NOW);
    expect([themes.get("TSLA"), themes.get("FICTA"), themes.get("NVDA")]).toEqual(["ai-chips", "energy", "ai-chips"]);
    expect(STARTING_THEMES.get("TSLA")).toBe("cars"); // the list itself never changes
  });

  it("go by when a change takes effect, not by when it was saved", () => {
    const rows = [row("TSLA", "ai-chips", { effectiveAt: later(-1) }), row("TSLA", "other", { effectiveAt: later(-2) })];
    expect(themesAt(rows, NOW).get("TSLA")).toBe("ai-chips");
  });

  it("leave out waiting and cancelled changes, and take one at the exact moment", () => {
    const waiting = row("TSLA", "ai-chips", { effectiveAt: OPEN });
    expect(themesAt([waiting], later(-1, OPEN)).get("TSLA")).toBe("cars");
    expect(themesAt([waiting], OPEN).get("TSLA")).toBe("ai-chips");
    expect(themesAt([{ ...waiting, cancelledAt: NOW }], OPEN).get("TSLA")).toBe("cars");
  });

  it("have none for a stock whose stored theme isn't known, instead of the starting list's", () => {
    expect(themesAt([row("NVDA", "a-theme-from-later")], NOW).has("NVDA")).toBe(false);
  });
});

describe("planning a correction", () => {
  it("applies a first theme at once with no PIN", () => {
    expect(planThemes([], want({ FICTA: "energy" }), NOW)).toEqual({
      changes: [{ symbol: "FICTA", oldTheme: null, newTheme: "energy", effectiveAt: NOW }], cancel: [], needsPin: false, opensAt: OPEN,
    });
  });

  it("needs the PIN and the next open to move a stock, whichever way", () => {
    for (const [symbol, theme] of [["NVDA", "other"], ["KO", "ai-chips"]] as const) {
      expect(planThemes([], want({ [symbol]: theme }), NOW)).toMatchObject({ needsPin: true, changes: [{ symbol, newTheme: theme, effectiveAt: OPEN }] });
    }
  });

  it("asks for the PIN when only one of several needs it", () => {
    const plan = planThemes([], want({ FICTA: "energy", NVDA: "other", KO: "everyday" }), NOW);
    expect(plan.needsPin).toBe(true);
    expect(plan.changes.map((c) => [c.symbol, c.effectiveAt])).toEqual([["FICTA", NOW], ["NVDA", OPEN]]);
  });

  it("waits out a weekend and a holiday", () => {
    expect(planThemes([], want({ NVDA: "other" }), new Date("2026-12-31T21:30:00Z")).opensAt).toEqual(new Date("2027-01-04T14:30:00Z"));
  });

  it("replaces a waiting change, and leaves it when the theme in force is submitted", () => {
    const waiting = row("NVDA", "other", { effectiveAt: OPEN });
    expect(planThemes([waiting], want({ NVDA: "energy" }), NOW)).toMatchObject({ cancel: [waiting.id], changes: [{ newTheme: "energy" }] });
    expect(planThemes([waiting], want({ NVDA: "ai-chips" }), NOW)).toMatchObject({ cancel: [], changes: [], needsPin: false });
  });

  it("lists only what's still waiting, the latest per stock", () => {
    const rows = [row("NVDA", "other", { effectiveAt: OPEN }), row("NVDA", "energy", { effectiveAt: OPEN }), row("KO", "other", { effectiveAt: OPEN, cancelledAt: NOW }), row("MU", "other")];
    expect([...pendingThemes(rows, NOW).values()].map((p) => [p.symbol, p.newTheme])).toEqual([["NVDA", "energy"]]);
    expect(pendingThemes(rows, OPEN).size).toBe(0);
  });

  it("never lets a stock that has a theme change it without the PIN, whatever came before", () => {
    const theme = fc.constantFrom(...STOCK_THEMES.map((t) => t.id));
    const change = fc.record({ symbol: fc.constantFrom("NVDA", "FICTA"), newTheme: theme, hours: fc.integer({ min: -72, max: 72 }), cancelled: fc.boolean() });
    fc.assert(fc.property(fc.array(change, { maxLength: 6 }), fc.constantFrom("NVDA", "FICTA"), theme, (history, symbol, next) => {
      const rows = history.map((h) => row(h.symbol, h.newTheme, { effectiveAt: later(h.hours * 3_600_000), cancelledAt: h.cancelled ? NOW : null }));
      const before = themesAt(rows, NOW).get(symbol);
      const plan = planThemes(rows, new Map([[symbol, next]]), NOW);
      expect(plan.needsPin).toBe(before !== undefined && before !== next);
      if (before !== undefined) expect(plan.changes.every((c) => c.effectiveAt > NOW)).toBe(true);
    }), { numRuns: 500 });
  });
});

describe("how much of the account each theme is", () => {
  const position = (symbol: string, marketValue: number, quantity = 1) => ({ symbol, quantity, marketValue });
  const shares = (positions: Parameters<typeof themeShares>[0], value = 1000) => {
    const s = themeShares(positions, value, STARTING_THEMES);
    return { ...Object.fromEntries(s.themes.filter((t) => t.bps > 0).map((t) => [t.name, t.bps])), unknown: s.unknown };
  };

  it("adds up each theme and keeps stocks without one apart", () => {
    expect(shares([position("NVDA", 240), position("AMD", 230), position("KO", 100), position("FICTB", 30), position("FICTA", 20)])).toEqual({
      "AI and chips": 4_700, "Everyday spending": 1_000, unknown: { symbols: ["FICTA", "FICTB"], bps: 500 },
    });
  });

  it("rounds up, skips sold-out rows, and copes with an empty account", () => {
    expect(shares([position("NVDA", 500.01), position("KO", 100, 0)])).toEqual({ "AI and chips": 5_001, unknown: { symbols: [], bps: 0 } });
    expect(shares([], 0)).toEqual({ unknown: { symbols: [], bps: 0 } });
    expect(shares([position("NVDA", 10)], 0)).toEqual({ unknown: { symbols: [], bps: 0 } });
  });
});

describe("the change log", () => {
  it("saves a first theme now and a move for the open, and keeps every row", async () => {
    await saveThemes(db, want({ FICTA: "energy" }), false, NOW);
    await saveThemes(db, want({ FICTA: "health" }), true, later(1_000));
    expect((await loadThemes(db, NOW)).get("FICTA")).toBe("energy");
    expect((await loadThemes(db, OPEN)).get("FICTA")).toBe("health");
    expect(await loadThemeChanges(db)).toMatchObject([
      { symbol: "FICTA", oldTheme: null, newTheme: "energy", requestedAt: NOW, effectiveAt: NOW, cancelledAt: null },
      { symbol: "FICTA", oldTheme: "energy", newTheme: "health", effectiveAt: OPEN, cancelledAt: null },
    ]);
  });

  it("saves nothing at all when a move is among them and the PIN wasn't checked", async () => {
    expect(await saveThemes(db, want({ FICTA: "energy", NVDA: "other" }), false, NOW)).toBeNull();
    expect(await loadThemeChanges(db)).toEqual([]);
  });

  it("doesn't let two saves at once turn a move into a first theme", async () => {
    const saved = await Promise.all([saveThemes(db, want({ FICTA: "energy" }), false, NOW), saveThemes(db, want({ FICTA: "health" }), false, NOW)]);
    expect(saved.filter((s) => s === null)).toHaveLength(1);
    expect(await loadThemeChanges(db)).toHaveLength(1);
  });

  it("replaces a waiting change in the same save", async () => {
    await saveThemes(db, want({ NVDA: "other" }), true, NOW);
    await saveThemes(db, want({ NVDA: "energy" }), true, NOW);
    expect((await loadThemeChanges(db)).map((r) => [r.newTheme, r.cancelledAt])).toEqual([["other", NOW], ["energy", null]]);
  });

  it("cancels a waiting change once, and never one in effect", async () => {
    await saveThemes(db, want({ NVDA: "other", FICTA: "energy" }), true, NOW);
    const [move, first] = await loadThemeChanges(db);
    expect(await cancelTheme(db, first.id, NOW)).toBe(false);
    expect(await cancelTheme(db, move.id, OPEN)).toBe(false);
    expect(await cancelTheme(db, move.id, NOW)).toBe(true);
    expect(await cancelTheme(db, move.id, NOW)).toBe(false);
    expect((await loadThemes(db, OPEN)).get("NVDA")).toBe("ai-chips");
  });

  it("covers watched stocks and ones held at the last reading, once each", async () => {
    await db.symbol.createMany({ data: [{ symbol: "NVDA" }, { symbol: "FICTA" }, { symbol: "GONEX", onWatchlist: false }] });
    const account = { accountValue: 100, cash: 0, buyingPower: 0 };
    await db.portfolioSnapshot.create({ data: { ts: later(-DAY), ...account, positions: { create: [{ symbol: "OLDXX", quantity: 1, marketValue: 1 }] } } });
    await db.portfolioSnapshot.create({ data: { ts: NOW, ...account, positions: { create: [{ symbol: "NVDA", quantity: 1, marketValue: 1 }, { symbol: "HELDX", quantity: 0.5, marketValue: 1 }, { symbol: "SOLDX", quantity: 0, marketValue: 0 }] } } });
    expect(await themedSymbols(db)).toEqual(["FICTA", "HELDX", "NVDA"]);
  });

  it("says which new stocks still need a theme", async () => {
    expect(await missingThemeText(db, ["NVDA", "KO"], NOW)).toBeNull();
    expect(await missingThemeText(db, [], NOW)).toBeNull();
    expect(await missingThemeText(db, ["NVDA", "FICTA"], NOW)).toBe("FICTA has no stock theme yet. Dawn can't buy it until you set one in Settings.");
    expect(await missingThemeText(db, ["FICTA", "FICTB"], NOW)).toBe("FICTA, FICTB have no stock theme yet. Dawn can't buy them until you set one in Settings.");
    await saveThemes(db, want({ FICTA: "energy" }), false, NOW);
    expect(await missingThemeText(db, ["FICTA"], NOW)).toBeNull();
  });
});

describe("the stock_themes migration", () => {
  it("adds one empty table and changes no other table or row", () => {
    const root = "prisma/migrations";
    const all = readdirSync(root).filter((f) => /^\d/.test(f)).sort();
    const mine = all.findIndex((f) => f.endsWith("_stock_themes"));
    expect(mine).toBeGreaterThan(0);
    const raw = new DatabaseSync(":memory:");
    const apply = (names: string[]) => names.forEach((n) => raw.exec(readFileSync(path.join(root, n, "migration.sql"), "utf8")));
    apply(all.slice(0, mine));
    raw.exec(`INSERT INTO "Symbol" (symbol) VALUES ('TESTA')`);
    raw.exec(`INSERT INTO "RiskLimitChange" (requestedAt, key, oldValue, newValue, riskier, effectiveAt) VALUES ('2026-12-01', 'maxOrderCents', 1, 2, 1, '2026-12-01')`);
    raw.exec(`INSERT INTO "PortfolioSnapshot" (ts, accountValue, cash, buyingPower) VALUES ('2026-12-01', 1000, 500, 500)`);
    const tables = () => raw.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`).all();
    const rows = () => ["Symbol", "RiskLimitChange", "PortfolioSnapshot"].map((t) => raw.prepare(`SELECT * FROM "${t}"`).all());
    const before = [tables(), rows()];
    apply(all.slice(mine, mine + 1));
    expect(tables().filter((t) => t.name !== "StockThemeChange")).toEqual(before[0]);
    expect(rows()).toEqual(before[1]);
    expect(raw.prepare(`SELECT * FROM "StockThemeChange"`).all()).toEqual([]);
    raw.close();
  });
});
