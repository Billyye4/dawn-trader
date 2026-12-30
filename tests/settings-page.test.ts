// The categories on Settings and the folded groups in the long ones, rendered
// whole against a real test database. Every PIN, account and change is made up.

import { globSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), holder: { db: null as unknown }, env: { DATABASE_URL: "file:C:/somewhere/dawn.db" } };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.holder.db; } }));
vi.mock("@/lib/env", async (original) => ({ ...(await original<typeof import("@/lib/env")>()), env: mocks.env }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("@/lib/agent/pretend-cookie", () => ({ readPretendCents: async () => 10_000 }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/server", () => ({ connection: async () => undefined }));
import { FoldedGroup } from "@/app/settings/FoldedGroup";
import SettingsPage from "@/app/settings/page";
import { LIMIT_GROUPS, LIMIT_KEYS } from "@/lib/checklist/limit-edits";
import { setFirstPin } from "@/lib/security/pin";
import { isSettingsTab, SETTINGS_TAB_LABEL, SETTINGS_TABS, settingsHref, type SettingsTab } from "@/lib/settings-tabs";
import { STOCK_THEMES } from "@/lib/stock-themes/list";
import { testDb } from "./helpers/db";
import { NOW, PIN } from "./helpers/picks";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);
const OPEN = new Date("2027-01-06T14:30:00Z"); // Wed 9:30 AM ET

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await db.stockThemeChange.deleteMany(); await db.riskLimitChange.deleteMany(); await db.killSwitchChange.deleteMany();
  await db.portfolioSnapshot.deleteMany(); await db.symbol.deleteMany(); await db.pinCredential.deleteMany();
  await db.symbol.createMany({ data: ["NVDA", "AMD", "KO", "FICTA"].map((symbol) => ({ symbol })) });
});
afterEach(() => { vi.useRealTimers(); });

const render = async (tab?: string | string[]) => {
  const { prelude } = await prerender(createElement(SettingsPage, { params: Promise.resolve({}), searchParams: Promise.resolve(tab === undefined ? {} : { tab }) }));
  return (await new Response(prelude as ReadableStream).text()).replace(/<!-- -->/g, ""); // React puts these between pieces of text
};
const panels = (page: string) => [...page.matchAll(/<h2 id="([^"]+)"/g)].map((m) => m[1]);
const chosen = (page: string) => [...page.matchAll(/<a [^>]*aria-current="page"[^>]*>([^<]+)</g)].map((m) => m[1]);
/** One folded group: whether it's open, its line, and all of it. */
const group = (page: string, title: string) => {
  const all = page.split("<details").slice(1).map((d) => d.slice(0, d.indexOf("</details>")));
  const html = all.find((d) => d.includes(`<span class="font-medium">${title}</span>`)) ?? "";
  return { open: / open=""/.test(html.slice(0, html.indexOf(">"))), line: html.slice(0, html.indexOf("</summary>")).replace(/^[^>]*>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), html };
};

const PANELS: Record<SettingsTab, string[]> = {
  general: ["appearance", "reserve", "pretend", "later"],
  safety: ["kill-switch", "pin", "notifications", "backups"],
  limits: ["limits"],
  themes: ["stock-themes"],
};

describe("the categories", () => {
  it.each(SETTINGS_TABS.map((t) => [t]))("%s shows its own panels and nothing else", async (tab) => {
    const page = await render(tab);
    expect(panels(page)).toEqual(PANELS[tab]);
    expect(chosen(page)).toEqual([SETTINGS_TAB_LABEL[tab]]);
    for (const t of SETTINGS_TABS) expect(page).toContain(`href="${settingsHref(t)}"`);
  });

  it.each([["no category", undefined], ["an unknown one", "secrets"], ["an empty one", ""], ["two at once", ["limits", "safety"]], ["a built-in name", "constructor"]] as [string, string | string[] | undefined][])("shows General for %s", async (_, tab) => {
    const page = await render(tab);
    expect(panels(page)).toEqual(PANELS.general);
    expect(chosen(page)).toEqual(["General"]);
  });

  it("never puts what's in the address on the page", async () => {
    expect(await render("<b>made-up</b>")).not.toContain("made-up");
  });

  it("knows its own names only", () => {
    expect(SETTINGS_TABS.every(isSettingsTab)).toBe(true);
    for (const v of ["", "Safety", "toString", null, undefined, 1, ["safety"]]) expect(isSettingsTab(v)).toBe(false);
  });

  it("has addresses for a category and for a panel in it", () => {
    expect(settingsHref("general")).toBe("/settings");
    expect(settingsHref("general", "reserve")).toBe("/settings#reserve");
    expect(settingsHref("safety")).toBe("/settings?tab=safety");
    expect(settingsHref("safety", "kill-switch")).toBe("/settings?tab=safety#kill-switch");
  });
});

describe("links into Settings", () => {
  const sources = globSync("src/**/*.{ts,tsx}", { exclude: (f) => String(f).includes("generated") }).map((f) => [f, readFileSync(f, "utf8")] as const);

  it("were all read", () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it("each name a panel that's in that category", () => {
    const links = sources.flatMap(([file, text]) => [...text.matchAll(/settingsHref\("(\w+)", "([\w-]+)"\)/g)].map((m) => ({ file, tab: m[1], panel: m[2] })));
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const l of links) expect(PANELS[l.tab as SettingsTab], `${l.file}: ${l.panel}`).toContain(l.panel);
  });

  it("don't use the old addresses, which open General", () => {
    for (const [file, text] of sources) expect(text, file).not.toMatch(/["'`]\/settings[#?]/);
  });

  it("don't send you to Risk limits for the PIN, which is in Safety now", () => {
    for (const [file, text] of sources) expect(text, file).not.toMatch(/PIN[^\n]{0,40}Settings (>|&gt;) Risk limits/);
  });
});

describe("Safety", () => {
  it("says whether there's a PIN, and asks for the current one only then", async () => {
    let page = await render("safety");
    expect(page).toContain("No PIN yet.");
    expect(page).not.toContain('name="currentPin"');
    await setFirstPin(db, PIN, NOW);
    page = await render("safety");
    expect(page).toContain("A PIN is set.");
    expect(page).toContain('name="currentPin"');
    expect(page).not.toContain(PIN);
  });
});

describe("the folded risk limits", () => {
  it("start closed, one line per group, with every limit still in the form", async () => {
    const page = await render("limits");
    for (const g of LIMIT_GROUPS) expect(group(page, g).open, g).toBe(false);
    expect(group(page, "Per trade").line).toBe("Per trade 6 limits");
    const form = page.slice(page.indexOf("<form"), page.indexOf("</form>"));
    for (const key of LIMIT_KEYS) expect(form.split(`name="${key}"`), key).toHaveLength(2);
  });

  it("open only the group with a waiting change, and say so", async () => {
    await db.riskLimitChange.create({ data: { key: "maxThemeBps", oldValue: 5000, newValue: 6000, riskier: true, requestedAt: NOW, effectiveAt: OPEN } });
    const page = await render("limits");
    expect(LIMIT_GROUPS.filter((g) => group(page, g).open)).toEqual(["Per trade"]);
    expect(group(page, "Per trade").line).toBe("Per trade 6 limits 1 pending");
    expect(group(page, "Per trade").html).toContain("Pending: 60% from Wed, Jan 6, 9:30 AM ET");
  });

  it("close again once the change is in effect or cancelled", async () => {
    const { id } = await db.riskLimitChange.create({ data: { key: "maxThemeBps", oldValue: 5000, newValue: 6000, riskier: true, requestedAt: NOW, effectiveAt: OPEN } });
    vi.setSystemTime(OPEN);
    expect(group(await render("limits"), "Per trade").open).toBe(false);
    vi.setSystemTime(NOW);
    await db.riskLimitChange.update({ where: { id }, data: { cancelledAt: NOW } });
    expect(group(await render("limits"), "Per trade").open).toBe(false);
  });
});

describe("the folded stock themes", () => {
  const hold = (nvda: number) => db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1000, cash: 0, buyingPower: 0, positions: { create: [{ symbol: "NVDA", quantity: 1, marketValue: nvda }] } } });

  it("open for a stock with no theme, and stay closed otherwise", async () => {
    await hold(500);
    const page = await render("themes");
    expect(group(page, "No theme yet")).toMatchObject({ open: true, line: "No theme yet Dawn can&#x27;t buy these until you set one · 1 stock FICTA" });
    expect(group(page, "AI and chips")).toMatchObject({ open: false, line: "AI and chips 50% of the account · 2 stocks AMD, NVDA" });
    expect(group(page, "Everyday spending").open).toBe(false);
  });

  it("open for a theme over the limit", async () => {
    await hold(500.1);
    const page = await render("themes");
    expect(group(page, "AI and chips").open).toBe(true);
    expect(group(page, "Everyday spending").open).toBe(false);
  });

  it("open for a waiting move", async () => {
    await db.stockThemeChange.create({ data: { symbol: "KO", oldTheme: "everyday", newTheme: "other", requestedAt: NOW, effectiveAt: OPEN } });
    const page = await render("themes");
    expect(group(page, "Everyday spending")).toMatchObject({ open: true, line: expect.stringContaining("1 pending") });
    expect(group(page, "AI and chips").open).toBe(false);
  });

  it("keep every stock's menu in the form while closed", async () => {
    const page = await render("themes");
    const form = page.slice(page.indexOf("<form"), page.indexOf("</form>"));
    for (const s of ["NVDA", "AMD", "KO", "FICTA"]) expect(form.split(`name="theme:${s}"`), s).toHaveLength(2);
    expect(STOCK_THEMES.filter((t) => group(page, t.name).html)).toHaveLength(2); // empty themes are left out
  });
});

describe("a folded group", () => {
  const html = (attention: boolean, marks: { text: string; bad?: boolean }[] = []) => {
    const props = { title: "Fruit", detail: "2 kinds", attention, marks, children: "inside" };
    return renderToStaticMarkup(createElement(FoldedGroup, props));
  };

  it("opens by itself only when something needs you", () => {
    expect(html(false)).toMatch(/^<details class=/);
    expect(html(true)).toMatch(/^<details open=""/);
  });

  it("keeps what's inside while closed, and marks trouble in red", () => {
    expect(html(false)).toContain("inside");
    expect(html(false, [{ text: "Check a value", bad: true }, { text: "Not saved yet" }])).toMatch(/text-loss">Check a value<[\s\S]*bg-accent">Not saved yet</);
  });
});
