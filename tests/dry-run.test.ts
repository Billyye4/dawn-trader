// The checklist dry run in the inbox: turning stored rows into checklist
// inputs, the rule marks, the summary, and the database loader. All symbols,
// prices and account amounts are made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { approvedLine, cents, dryRunEntry, loadDryRuns, loadEarnings, loadOrders, RULE_LABELS, summarize, SUGGESTED_CEILINGS, type DryRun, type DryRunRows } from "@/lib/checklist/dry-run";
import { resolveLimits } from "@/lib/checklist/limits";
import { loadLimits } from "@/lib/checklist/limit-store";
import { seedAgentDemo } from "@/lib/demo/agent-seed";
import type { ThemeMap } from "@/lib/stock-themes/changes";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const AT = new Date("2027-01-05T17:30:00Z"); // 12:30 PM ET
const LIMITS = resolveLimits();
const THEMES: ThemeMap = new Map([["TEST", "other"], ["OTHR", "energy"]]);
// Fetched that morning, covering Dec 29 to Jan 28; the next report (Jan 28) is
// outside the 7-day window from Jan 5.
const EARNINGS = { fetchedAt: new Date("2027-01-05T12:31:00Z"), coveredFrom: "2026-12-29", coveredThrough: "2027-01-28", reportDates: ["2027-01-28"] };

// A $1,000 account with $500 buying power; a $20 stock with a 2.00 stop distance.
const rows = (o: Partial<DryRunRows> = {}): DryRunRows => ({
  suggestion: { symbol: "TEST", stop: 18.01, target: 23.01, priceObservedAt: AT },
  quote: { last: 20, bid: 19.99, ask: 20.01, ts: AT },
  snapshot: { accountValue: 1000, buyingPower: 500, positions: [] },
  eligible: true,
  watchlist: ["TEST", "OTHR"],
  themes: THEMES,
  reserveCents: 2000,
  earnings: EARNINGS,
  orders: [],
  ...o,
});
const checked = (r: DryRun) => {
  if (r.kind !== "checked") throw new Error("expected a checked dry run");
  return r;
};

describe("dryRunEntry", () => {
  it("sizes a passing suggestion at the ask and reports risk and share of the account", () => {
    const r = checked(dryRunEntry(rows(), LIMITS, null));
    // Risk: $10 / $2.00 = 5 shares; the $100 maximum allows 4 at $20.01.
    expect(r.result).toMatchObject({ ok: true, order: { quantity: 4, limitCents: 2001, valueCents: 8004, auto: false } });
    expect(r.riskCents).toBe(4 * 200);
    expect(r.equityShareBps).toBe(800); // $80.04 of $1,000
    expect(approvedLine(r)).toBe("Would pass: 4 shares at $20.01 ($80.04)");
    expect(r.ceilings).toBe("suggested");
  });

  it("marks assumed rules as assumed and real ones as passed", () => {
    const r = checked(dryRunEntry(rows(), LIMITS, null));
    const mark = (rule: string) => r.marks.find((m) => m.rule === rule)?.mark;
    expect(mark("killSwitch")).toBe("assumed");
    expect(mark("session")).toBe("assumed");
    expect(mark("approval")).toBe("assumed");
    expect(mark("size")).toBe("passed");
    expect(mark("earnings")).toBe("passed");
    expect(r.marks).toHaveLength(17);
    expect(mark("dayTrades")).toBe("passed");
    expect(r.marks.map((m) => m.rule)).not.toContain("input");
  });

  it("marks rules before a block as passed, the block as failed, and the rest as not reached", () => {
    const r = checked(dryRunEntry(rows({ snapshot: { accountValue: 100, buyingPower: 100, positions: [] } }), LIMITS, null));
    expect(r.result).toMatchObject({ ok: false, rule: "size" });
    const marks = Object.fromEntries(r.marks.map((m) => [m.rule, m.mark]));
    expect(marks).toMatchObject({ levels: "passed", size: "failed", orderValue: "not reached", approval: "not reached" });
    expect(r.riskCents).toBeNull();
    expect(approvedLine(r)).toBeNull();
  });

  it("marks nothing reached when a pre-check fails", () => {
    const r = checked(dryRunEntry(rows(), resolveLimits({ unknownLimit: 1 }), null));
    expect(r.result).toMatchObject({ ok: false, rule: "limits" });
    expect(r.marks.every((m) => m.mark === "not reached")).toBe(true);
  });

  it("checks as of the quote's own time, so an old quote isn't the reason it fails", () => {
    const old = new Date(AT.getTime() - 50 * 60_000);
    const r = checked(dryRunEntry(rows({ quote: { last: 20, bid: 19.99, ask: 20.01, ts: old } }), LIMITS, null));
    expect(r.result.ok).toBe(true);
  });

  it("uses the .env ceilings when set, and says so", () => {
    const r = checked(dryRunEntry(rows(), LIMITS, { maxOrderCents: 5_000, maxDailyOrderCents: 10_000 }));
    expect(r.ceilings).toBe("env");
    expect(r.result).toMatchObject({ ok: true, order: { quantity: 2 } });
    expect(SUGGESTED_CEILINGS).toEqual({ maxOrderCents: 10_000, maxDailyOrderCents: 30_000 });
  });

  it("can't check without a snapshot or a quote, and says why", () => {
    expect(dryRunEntry(rows({ snapshot: null }), LIMITS, null)).toEqual({ kind: "unavailable", reason: expect.stringContaining("snapshot") });
    expect(dryRunEntry(rows({ quote: null }), LIMITS, null)).toEqual({ kind: "unavailable", reason: expect.stringContaining("quote") });
  });

  it("blocks on a missing bid or ask instead of guessing a price", () => {
    expect(checked(dryRunEntry(rows({ quote: { last: 20, bid: null, ask: 20.01, ts: AT } }), LIMITS, null)).result).toMatchObject({ ok: false, rule: "quote" });
    expect(checked(dryRunEntry(rows({ quote: { last: 20, bid: 19.99, ask: null, ts: AT } }), LIMITS, null)).result).toMatchObject({ ok: false, rule: "quote" });
  });

  it("blocks symbols off the watchlist and suggestions without an eligible screen row", () => {
    expect(checked(dryRunEntry(rows({ watchlist: ["OTHR"] }), LIMITS, null)).result).toMatchObject({ rule: "allowlist" });
    expect(checked(dryRunEntry(rows({ eligible: false }), LIMITS, null)).result).toMatchObject({ rule: "eligible" });
    expect(checked(dryRunEntry(rows({ eligible: null }), LIMITS, null)).result).toMatchObject({ rule: "eligible" });
  });

  it("counts fractional holdings as held, without failing the whole-number check", () => {
    const positions = [
      { symbol: "AAA", quantity: 0.25, marketValue: 5 },
      { symbol: "BBB", quantity: 2.5, marketValue: 50 },
      { symbol: "CCC", quantity: 1, marketValue: 20 },
    ];
    const r = checked(dryRunEntry(rows({ snapshot: { accountValue: 1000, buyingPower: 500, positions } }), LIMITS, null));
    expect(r.result).toMatchObject({ ok: false, rule: "symbolsHeld" });
    const two = checked(dryRunEntry(rows({ snapshot: { accountValue: 1000, buyingPower: 500, positions: positions.slice(0, 2) } }), LIMITS, null));
    expect(two.result.ok).toBe(true);
  });

  it("blocks a suggestion whose symbol reports inside the window, and names the rule plainly", () => {
    const r = checked(dryRunEntry(rows({ earnings: { ...EARNINGS, reportDates: ["2027-01-08"] } }), LIMITS, null));
    expect(r.result).toMatchObject({ ok: false, rule: "earnings", detail: "TEST reports earnings on Jan 8, 2027, inside your 7-day window." });
    const marks = Object.fromEntries(r.marks.map((m) => [m.rule, m.mark]));
    expect(marks).toMatchObject({ eligible: "passed", earnings: "failed", quote: "not reached" });
    expect(RULE_LABELS.earnings).toBe("Earnings date");
    expect(summarize([r]).blocks).toEqual([{ rule: "earnings", label: "Earnings date", count: 1 }]);
  });

  it("blocks when there's no earnings calendar, rather than assuming no report", () => {
    expect(checked(dryRunEntry(rows({ earnings: null }), LIMITS, null)).result).toMatchObject({ ok: false, rule: "earnings" });
  });

  it("judges earnings as of the suggestion's quote time", () => {
    // A report on Jan 13 is outside the window on Jan 5, inside it on Jan 6.
    const jan13 = { ...EARNINGS, reportDates: ["2027-01-13"] };
    expect(checked(dryRunEntry(rows({ earnings: jan13 }), LIMITS, null)).result.ok).toBe(true);
    const next = new Date("2027-01-06T17:30:00Z");
    const r = checked(dryRunEntry(rows({ earnings: jan13, quote: { last: 20, bid: 19.99, ask: 20.01, ts: next } }), LIMITS, null));
    expect(r.result).toMatchObject({ rule: "earnings" });
  });

  it("counts day trades from the order history as of the quote's time", () => {
    const order = (side: string, createdAt: string, symbol = "TEST", state = "filled") => ({ symbol, side, state, createdAt: new Date(createdAt) });
    // TEST bought that morning: buying it again could lead to a day trade.
    const boughtToday = checked(dryRunEntry(rows({ orders: [order("buy", "2027-01-05T15:00:00Z")] }), LIMITS, null));
    expect(boughtToday.result).toMatchObject({ rule: "dayTrades", detail: expect.stringContaining("already bought today") });
    expect(boughtToday.marks.find((m) => m.rule === "dayTrades")?.mark).toBe("failed");
    // Two day trades that week fill the default budget.
    const twoDayTrades = [order("buy", "2027-01-04T15:00:00Z", "AAA"), order("sell", "2027-01-04T18:00:00Z", "AAA"),
      order("buy", "2027-01-05T15:00:00Z", "BBB"), order("sell", "2027-01-05T16:00:00Z", "BBB")];
    expect(checked(dryRunEntry(rows({ orders: twoDayTrades }), LIMITS, null)).result).toMatchObject({ rule: "dayTrades" });
    // Orders placed after the suggestion's quote don't count.
    expect(checked(dryRunEntry(rows({ orders: [order("buy", "2027-01-05T18:00:00Z")] }), LIMITS, null)).result.ok).toBe(true);
    // A cancelled buy doesn't count either.
    expect(checked(dryRunEntry(rows({ orders: [order("buy", "2027-01-05T15:00:00Z", "TEST", "cancelled")] }), LIMITS, null)).result.ok).toBe(true);
  });

  it("converts dollars to whole cents by rounding", () => {
    expect(cents(20.015)).toBe(2002);
    expect(cents(0.1 + 0.2)).toBe(30);
    expect(cents(19.999)).toBe(2000);
    expect(cents(0)).toBe(0);
  });

  it("keeps the cash reserve out of what an order may use", () => {
    const r = checked(dryRunEntry(rows({ snapshot: { accountValue: 1000, buyingPower: 90, positions: [] }, reserveCents: 2000 }), LIMITS, null));
    expect(r.result).toMatchObject({ ok: false, rule: "orderValue" });
  });
});

describe("summarize", () => {
  it("counts passes, blocks by rule (most common first) and unchecked ones", () => {
    const pass = dryRunEntry(rows(), LIMITS, null);
    const size = dryRunEntry(rows({ snapshot: { accountValue: 100, buyingPower: 100, positions: [] } }), LIMITS, null);
    const allow = dryRunEntry(rows({ watchlist: [] }), LIMITS, null);
    const none = dryRunEntry(rows({ quote: null }), LIMITS, null);
    const s = summarize([pass, size, size, allow, none]);
    expect(s).toMatchObject({ total: 5, passed: 1, unavailable: 1 });
    expect(s.blocks.map((b) => [b.rule, b.count])).toEqual([["size", 2], ["allowlist", 1]]);
    expect(s.blocks[0].label).toBe("Size within risk per trade");
  });

  it("orders tied blocks by the checklist's own order", () => {
    const s = summarize([dryRunEntry(rows({ eligible: false }), LIMITS, null), dryRunEntry(rows({ watchlist: [] }), LIMITS, null)]);
    expect(s.blocks.map((b) => b.rule)).toEqual(["allowlist", "eligible"]);
  });

  it("handles no suggestions", () => {
    expect(summarize([])).toEqual({ total: 0, passed: 0, unavailable: 0, blocks: [] });
  });
});

describe("loadDryRuns", () => {
  beforeEach(async () => {
    await db.suggestion.deleteMany();
    await db.agentRun.deleteMany();
    await db.screenRun.deleteMany();
    await db.portfolioSnapshot.deleteMany();
    await db.quote.deleteMany();
    await db.symbol.deleteMany();
    await db.earningsEvent.deleteMany();
    await db.earningsCoverage.deleteMany();
    await db.brokerOrder.deleteMany();
    await db.riskLimitChange.deleteMany();
  });

  async function fixture(o: { onWatchlist?: boolean; eligible?: boolean; snapshotAt?: Date; quoteAt?: Date } = {}) {
    await db.symbol.create({ data: { symbol: "TEST", name: "Test Co", onWatchlist: o.onWatchlist ?? true } });
    const screen = await db.screenRun.create({ data: { ts: AT, asOf: AT, kind: "live", ruleSetVersion: "t", validationVersion: "t", config: {}, cacheKey: "k" + Math.random(), watchlistKey: "TEST" } });
    await db.screenResult.create({ data: { screenRunId: screen.id, symbol: "TEST", score: 1, indicators: {}, rules: {}, passed: true, eligible: o.eligible ?? true } });
    await db.quote.create({ data: { symbol: "TEST", ts: o.quoteAt ?? AT, last: 20, bid: 19.99, ask: 20.01, fetchedAt: AT } });
    await db.earningsCoverage.create({ data: { symbol: "TEST", fromDate: "2026-12-29", throughDate: "2027-01-28", fetchedAt: new Date("2027-01-05T12:31:00Z") } });
    await db.portfolioSnapshot.create({ data: { ts: o.snapshotAt ?? new Date(AT.getTime() - 60_000), accountValue: 1000, cash: 500, buyingPower: 500,
      positions: { create: [{ symbol: "OTHR", quantity: 1, marketValue: 30 }] } } });
    const run = await db.agentRun.create({ data: { screenRunId: screen.id, startedAt: AT, status: "ok", promptVersion: "t", reservedCents: 0, ownerPid: 0, seed: 1, benchmark: "SPY", benchmarkPrice: 1 } });
    return db.suggestion.create({ data: { agentRunId: run.id, source: "agent", pairIndex: 0, symbol: "TEST", thesis: "t", risks: [], createdAt: AT,
      sessionDate: "2027-01-05", priceAtSuggestion: 20, priceObservedAt: AT, stop: 18.01, target: 23.01 }, include: { run: true } });
  }

  it("finds the snapshot and quote from just before the suggestion and checks it", async () => {
    const s = await fixture();
    const r = (await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)!;
    expect(r.kind === "checked" && r.result).toMatchObject({ ok: true, order: { quantity: 4 } });
  });

  it("ignores snapshots and quotes from after the suggestion", async () => {
    const later = new Date(AT.getTime() + 60_000);
    const s = await fixture({ snapshotAt: later });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ kind: "unavailable" });
    await db.portfolioSnapshot.deleteMany();
    await db.quote.deleteMany();
    await db.quote.create({ data: { symbol: "TEST", ts: later, last: 20, bid: 19.99, ask: 20.01, fetchedAt: later } });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("snapshot") });
  });

  it("ignores a quote more than an hour before the suggestion", async () => {
    const s = await fixture({ quoteAt: new Date(AT.getTime() - 61 * 60_000) });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("quote") });
  });

  it("uses the watchlist as the allowlist and the run's own screen row", async () => {
    const off = await fixture({ onWatchlist: false });
    expect((await loadDryRuns(db, [off], LIMITS, THEMES, null)).get(off.id)).toMatchObject({ result: { rule: "allowlist" } });
  });

  it("uses the stored cash reserve", async () => {
    const s = await fixture();
    await db.cashReserve.upsert({ where: { id: 1 }, create: { id: 1, amountCents: 45_000, dueDay: 20, remindDays: 3 }, update: { amountCents: 45_000 } });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ result: { rule: "orderValue" } });
    await db.cashReserve.deleteMany();
  });

  it("uses the stored limits in force, not pending ones (the inbox loads them this way)", async () => {
    const s = await fixture();
    // Lowered to $10 at once: a $20 share no longer fits. A raise to $500 waits for the open.
    await db.riskLimitChange.createMany({ data: [
      { key: "autoMaxOrderCents", oldValue: 5_000, newValue: 1_000, riskier: false, requestedAt: AT, effectiveAt: AT },
      { key: "maxOrderCents", oldValue: 10_000, newValue: 1_000, riskier: false, requestedAt: AT, effectiveAt: AT },
      { key: "riskPerTradeBps", oldValue: 100, newValue: 300, riskier: true, requestedAt: AT, effectiveAt: new Date("2027-01-06T14:30:00Z") },
    ] });
    const limits = await loadLimits(db, AT);
    expect(limits).toMatchObject({ ok: true, limits: { maxOrderCents: 1_000, riskPerTradeBps: 100 } });
    expect((await loadDryRuns(db, [s], limits, THEMES, null)).get(s.id)).toMatchObject({ result: { rule: "size", detail: expect.stringContaining("per-order maximum of $10.00") } });
  });

  it("blocks every entry when a stored limit is invalid", async () => {
    const s = await fixture();
    await db.riskLimitChange.create({ data: { key: "maxDayTrades", oldValue: 2, newValue: 9, riskier: true, requestedAt: AT, effectiveAt: AT } });
    const r = (await loadDryRuns(db, [s], await loadLimits(db, AT), THEMES, null)).get(s.id)!;
    expect(r.kind === "checked" && r.result).toMatchObject({ ok: false });
  });

  it("returns nothing for no suggestions", async () => {
    expect((await loadDryRuns(db, [], LIMITS, THEMES, null)).size).toBe(0);
  });

  it("uses the stored earnings calendar: a report in the window blocks, and no calendar blocks too", async () => {
    const s = await fixture();
    await db.earningsEvent.create({ data: { symbol: "TEST", reportDate: "2027-01-07", timing: "pm", verified: true, fetchedAt: AT } });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ result: { rule: "earnings", detail: expect.stringContaining("Jan 7, 2027") } });
    await db.earningsEvent.deleteMany();
    await db.earningsCoverage.deleteMany();
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ result: { rule: "earnings", detail: expect.stringContaining("no earnings calendar") } });
  });

  it("uses the stored order history for the day-trade rule", async () => {
    const s = await fixture();
    const order = (brokerId: string, side: string, createdAt: Date) =>
      ({ brokerId, symbol: "TEST", side, quantity: 1, state: "filled", createdAt, firstSeenAt: createdAt, lastSeenAt: createdAt });
    await db.brokerOrder.create({ data: order("t-1", "sell", new Date(AT.getTime() - 60 * 60_000)) });
    expect((await loadDryRuns(db, [s], LIMITS, THEMES, null)).get(s.id)).toMatchObject({ result: { rule: "dayTrades", detail: expect.stringContaining("sold today") } });
  });

  it("loads orders from the day-trade window before the earliest suggestion on", async () => {
    const at = (days: number) => new Date(AT.getTime() - days * 86_400_000);
    const order = (brokerId: string, createdAt: Date) =>
      ({ brokerId, symbol: "AAA", side: "buy", quantity: 1, state: "filled", createdAt, firstSeenAt: createdAt, lastSeenAt: createdAt });
    await db.brokerOrder.createMany({ data: [order("t-old", at(20)), order("t-edge", at(11)), order("t-new", at(1))] });
    const loaded = await loadOrders(db, [{ priceObservedAt: AT }, { priceObservedAt: at(-2) }]);
    expect(loaded.map((o) => o.createdAt.getTime()).sort()).toEqual([at(11).getTime(), at(1).getTime()]);
    expect(loaded[0]).toEqual({ symbol: "AAA", side: "buy", state: "filled", createdAt: expect.any(Date) });
    expect(await loadOrders(db, [])).toEqual([]);
  });

  it("loads only report dates inside each symbol's covered window", async () => {
    await db.earningsCoverage.createMany({ data: [
      { symbol: "AAA", fromDate: "2027-01-01", throughDate: "2027-01-31", fetchedAt: AT },
      { symbol: "BBB", fromDate: "2027-01-01", throughDate: "2027-01-31", fetchedAt: AT },
    ] });
    await db.earningsEvent.createMany({ data: [
      { symbol: "AAA", reportDate: "2026-10-20", fetchedAt: AT }, // an older fetch's report, outside the window
      { symbol: "AAA", reportDate: "2027-01-20", fetchedAt: AT },
      { symbol: "CCC", reportDate: "2027-01-10", fetchedAt: AT }, // no coverage, so not known
    ] });
    const known = await loadEarnings(db, ["AAA", "BBB", "CCC"]);
    expect(known.get("AAA")).toEqual({ fetchedAt: AT, coveredFrom: "2027-01-01", coveredThrough: "2027-01-31", reportDates: ["2027-01-20"] });
    expect(known.get("BBB")?.reportDates).toEqual([]);
    expect(known.has("CCC")).toBe(false);
  });
});

describe("demo fixtures", () => {
  it("give the newest demo agent pick a quote at its own time", async () => {
    await db.suggestion.deleteMany();
    await db.agentRun.deleteMany();
    await db.quote.deleteMany();
    await db.symbol.deleteMany();
    for (const symbol of ["AURORA", "LANTRN", "ZENITH"]) await db.symbol.create({ data: { symbol, name: symbol, onWatchlist: true } });
    const now = new Date("2027-01-06T17:00:00Z");
    const { ingestDailyBars } = await import("@/lib/ingest/ingest");
    const { FakeProvider } = await import("@/lib/ingest/fake-provider");
    await ingestDailyBars(db, { provider: new FakeProvider({ seed: 3 }), now, symbols: ["AURORA", "LANTRN", "ZENITH"], range: { from: new Date(now.getTime() - 60 * 86_400_000), to: now } });
    await seedAgentDemo(db, now);
    const picks = await db.suggestion.findMany({ where: { source: "agent" } });
    expect(picks.length).toBeGreaterThan(0);
    for (const p of picks) {
      const q = await db.quote.findFirst({ where: { symbol: p.symbol, ts: p.priceObservedAt } });
      expect(q?.bid).not.toBeNull();
      expect(q?.ask).not.toBeNull();
    }
  });
});
