// The phase 5 checklist: one test per rule with its edges, then property
// tests that generate thousands of accounts and proposals and check that no
// approved order ever breaks a limit. All accounts, prices and symbols are
// made up.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkEntry, checkExit, ENTRY_RULES,
  type EarningsKnowledge, type EntryProposal, type EntryState, type ExitProposal, type ExitState,
} from "@/lib/checklist/checklist";
import { addDays, etDate } from "@/lib/et-date";
import { ceilingsFrom, DEFAULT_LIMITS, effectiveOrderMax, resolveLimits, type Ceilings, type RiskLimits } from "@/lib/checklist/limits";
import { parseEnv } from "@/lib/env";

const NOW = new Date("2027-01-05T15:00:00Z"); // a Tuesday, 10:00 AM ET
const ago = (s: number) => new Date(NOW.getTime() - s * 1000);
const CEIL: Ceilings = { maxOrderCents: 10_000, maxDailyOrderCents: 30_000 };
const LIMITS = resolveLimits();
const DAY_MS = 86_400_000;
// Fetched an hour ago, covering Dec 29 to Jan 28. The 7-day window from today
// (Jan 5 ET) ends Jan 12, so the Jan 28 report is outside it.
const EARNINGS: EarningsKnowledge = { fetchedAt: ago(3_600), coveredFrom: "2026-12-29", coveredThrough: "2027-01-28", reportDates: ["2027-01-28"] };

// $1,000 account, $500 buying power, $20 reserve; a $20 stock.
const proposal = (o: Partial<EntryProposal> = {}): EntryProposal => ({ symbol: "TEST", limitCents: 2001, stopCents: 1900, targetCents: 2200, ...o });
const state = (o: Partial<EntryState> = {}): EntryState => ({
  now: NOW,
  killSwitch: false,
  session: "regular",
  enabledSessions: { extended: false, overnight: false },
  symbolTradable: true,
  allowlist: ["TEST", "OTHR"],
  eligible: true,
  earnings: EARNINGS,
  quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(2) },
  equityCents: 100_000,
  buyingPowerCents: 50_000,
  reserveCents: 2_000,
  holdings: [],
  last24h: { orders: 0, orderValueCents: 0, realizedLossCents: 0 },
  ordersLast10m: 0,
  approval: { expiresAt: new Date(NOW.getTime() + 3_600_000) },
  autoTrading: { on: false, entriesToday: 0 },
  soldAtLossLast30d: [],
  ...o,
});
const entry = (p: Partial<EntryProposal> = {}, s: Partial<EntryState> = {}, limits = LIMITS, ceilings: Ceilings | null = CEIL) =>
  checkEntry(proposal(p), state(s), limits, ceilings);
const ruleOf = (r: ReturnType<typeof checkEntry>) => (r.ok ? "ok" : r.rule);

describe("checkEntry: approved", () => {
  it("sizes a valid entry in whole shares and caps it at the per-order maximum", () => {
    const r = entry();
    // Risk: 1% of $1,000 = $10 over $1.01 a share = 9 shares; the $100 maximum allows 4.
    expect(r).toEqual({ ok: true, warnings: [], order: { symbol: "TEST", side: "buy", quantity: 4, limitCents: 2001, valueCents: 8004, auto: false } });
  });

  it("sizes by risk when risk is the tighter limit", () => {
    const r = entry({ limitCents: 1001, stopCents: 900, targetCents: 1200 }, { quote: { lastCents: 1000, bidCents: 999, askCents: 1001, at: ago(1) } });
    expect(r.ok && r.order.quantity).toBe(9); // $10 / $1.01 = 9.9, rounded down
  });
});

describe("checkEntry: each rule", () => {
  it("fails closed on amounts that aren't whole cents, negative, or not numbers", () => {
    expect(ruleOf(entry({ limitCents: 2001.5 }))).toBe("input");
    expect(ruleOf(entry({}, { equityCents: -1 }))).toBe("input");
    expect(ruleOf(entry({}, { buyingPowerCents: Number.NaN }))).toBe("input");
    expect(ruleOf(entry({}, { equityCents: Number.POSITIVE_INFINITY }))).toBe("input");
    expect(ruleOf(entry({}, { now: new Date("not a date") }))).toBe("input");
    expect(ruleOf(entry({}, { holdings: [{ symbol: "OTHR", quantity: 0.5, marketValueCents: 100 }] }))).toBe("input");
  });

  it("blocks everything when the stored limits aren't valid, with the reason", () => {
    const r = entry({}, {}, resolveLimits({ maxOrderCents: -5 }));
    expect(ruleOf(r)).toBe("limits");
    expect(!r.ok && r.detail).toContain("maxOrderCents");
  });

  it("blocks every entry while the .env ceilings are missing or not positive", () => {
    expect(ruleOf(entry({}, {}, LIMITS, null))).toBe("ceilings");
    expect(ruleOf(entry({}, {}, LIMITS, { maxOrderCents: 0, maxDailyOrderCents: 30_000 }))).toBe("ceilings");
  });

  it("blocks on the kill switch", () => {
    expect(ruleOf(entry({}, { killSwitch: true }))).toBe("killSwitch");
  });

  it("allows entries only in sessions you enabled, for symbols that trade then", () => {
    expect(ruleOf(entry({}, { session: "closed" }))).toBe("session");
    expect(ruleOf(entry({}, { session: "extended" }))).toBe("session");
    expect(ruleOf(entry({}, { session: "overnight", enabledSessions: { extended: true, overnight: false } }))).toBe("session");
    expect(ruleOf(entry({}, { session: "extended", enabledSessions: { extended: true, overnight: false } }))).toBe("ok");
    expect(ruleOf(entry({}, { symbolTradable: false }))).toBe("session");
  });

  it("blocks symbols off the allowlist, matching exactly", () => {
    expect(ruleOf(entry({ symbol: "NOPE" }))).toBe("allowlist");
    expect(ruleOf(entry({ symbol: "test" }))).toBe("allowlist");
  });

  it("blocks symbols that didn't pass the screen and gate", () => {
    expect(ruleOf(entry({}, { eligible: false }))).toBe("eligible");
  });

  it("blocks a report from today through the blackout window, in ET dates", () => {
    const reports = (...reportDates: string[]) => ({ earnings: { ...EARNINGS, reportDates } });
    expect(entry({}, reports("2027-01-05"))).toMatchObject({ ok: false, rule: "earnings", detail: "TEST reports earnings today, inside your 7-day window." });
    expect(entry({}, reports("2027-01-12"))).toMatchObject({ ok: false, rule: "earnings", detail: "TEST reports earnings on Jan 12, 2027, inside your 7-day window." });
    expect(ruleOf(entry({}, reports("2027-01-13")))).toBe("ok"); // the day after the window
    expect(ruleOf(entry({}, reports("2027-01-04")))).toBe("ok"); // already reported
    expect(ruleOf(entry({}, reports()))).toBe("ok"); // no report in the window, e.g. a fund
    // The earliest report in the window is the one named.
    const several = entry({}, reports("2027-01-28", "2027-01-09", "2027-01-07"));
    expect(!several.ok && several.detail).toContain("Jan 7, 2027");
    // 10 PM ET on Jan 5 is already Jan 6 in UTC; "today" is still Jan 5.
    const late = new Date("2027-01-06T03:00:00Z");
    const lateState = { now: late, quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: late }, approval: { expiresAt: new Date(late.getTime() + 60_000) } };
    expect(entry({}, { ...lateState, ...reports("2027-01-05") })).toMatchObject({ rule: "earnings", detail: expect.stringContaining("today") });
  });

  it("follows an edited blackout window", () => {
    const oneDay = resolveLimits({ earningsBlackoutDays: 1 });
    const reports = (d: string) => ({ earnings: { ...EARNINGS, reportDates: [d] } });
    expect(ruleOf(entry({}, reports("2027-01-06"), oneDay))).toBe("earnings");
    expect(ruleOf(entry({}, reports("2027-01-07"), oneDay))).toBe("ok");
    const twoWeeks = resolveLimits({ earningsBlackoutDays: 14 });
    expect(ruleOf(entry({}, reports("2027-01-19"), twoWeeks))).toBe("earnings");
  });

  it("fails closed when the earnings calendar is missing, stale or too short", () => {
    const r = entry({}, { earnings: null });
    expect(r).toMatchObject({ ok: false, rule: "earnings", detail: "Dawn has no earnings calendar for TEST yet, so its next report date is unknown." });
    // Fetched exactly 4 days ago is fine; a second more is stale.
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, fetchedAt: new Date(NOW.getTime() - 4 * DAY_MS) } }))).toBe("ok");
    const stale = entry({}, { earnings: { ...EARNINGS, fetchedAt: new Date(NOW.getTime() - 4 * DAY_MS - 1_000) } });
    expect(stale).toMatchObject({ rule: "earnings", detail: "The earnings calendar for TEST was fetched 4 days ago; the limit is 4." });
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, fetchedAt: ago(-3_600) } }))).toBe("ok"); // fetched after the check, e.g. a dry run
    // The calendar must cover today through the window's last day.
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, coveredFrom: "2027-01-05" } }))).toBe("ok");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, coveredFrom: "2027-01-06" } }))).toBe("earnings");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, coveredThrough: "2027-01-12" } }))).toBe("ok");
    const short = entry({}, { earnings: { ...EARNINGS, coveredThrough: "2027-01-11" } });
    expect(short).toMatchObject({ rule: "earnings", detail: "The earnings calendar covers Dec 29, 2026 to Jan 11, 2027, not the whole window from Jan 5, 2027 to Jan 12, 2027." });
  });

  it("fails closed on earnings dates that aren't real dates", () => {
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, coveredFrom: "2027-02-30" } }))).toBe("input");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, coveredThrough: "2027-13-01" } }))).toBe("input");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, reportDates: ["soon"] } }))).toBe("input");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, reportDates: ["2027-1-8"] } }))).toBe("input");
    expect(ruleOf(entry({}, { earnings: { ...EARNINGS, fetchedAt: new Date("not a date") } }))).toBe("input");
  });

  it("checks earnings after the screen gate and before the quote", () => {
    expect(ruleOf(entry({}, { eligible: false, earnings: null }))).toBe("eligible");
    expect(ruleOf(entry({}, { earnings: null, quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(999) } }))).toBe("earnings");
    expect(ENTRY_RULES.indexOf("earnings")).toBe(ENTRY_RULES.indexOf("eligible") + 1);
    expect(ENTRY_RULES.indexOf("quote")).toBe(ENTRY_RULES.indexOf("earnings") + 1);
  });

  it("needs a fresh, sane quote", () => {
    expect(ruleOf(entry({}, { quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(15) } }))).toBe("ok");
    expect(ruleOf(entry({}, { quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(16) } }))).toBe("quote");
    expect(ruleOf(entry({}, { quote: { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(-10) } }))).toBe("quote");
    expect(ruleOf(entry({}, { quote: { lastCents: 2000, bidCents: 2001, askCents: 1999, at: ago(1) } }))).toBe("quote");
    expect(ruleOf(entry({}, { quote: { lastCents: 2000, bidCents: 0, askCents: 2001, at: ago(1) } }))).toBe("quote");
  });

  it("limits the spread, tighter outside regular hours", () => {
    // Spread 10 on a midpoint of 2000 = 0.5%: exactly the regular limit.
    const atLimit = { lastCents: 2000, bidCents: 1995, askCents: 2005, at: ago(1) };
    expect(ruleOf(entry({ limitCents: 2005, targetCents: 2300 }, { quote: atLimit }))).toBe("ok");
    expect(ruleOf(entry({ limitCents: 2005, targetCents: 2300 }, { quote: { ...atLimit, askCents: 2006 } }))).toBe("quote");
    const extended = { session: "extended" as const, enabledSessions: { extended: true, overnight: false } };
    expect(ruleOf(entry({ limitCents: 2005, targetCents: 2300 }, { ...extended, quote: atLimit }))).toBe("quote");
  });

  it("re-checks the stop and target against the quote", () => {
    expect(ruleOf(entry({ stopCents: 2001 }))).toBe("levels");
    expect(ruleOf(entry({ stopCents: 0 }))).toBe("levels");
    expect(ruleOf(entry({ stopCents: 2000 }))).toBe("levels"); // the last trade is at the stop
    expect(ruleOf(entry({ targetCents: 2001 }))).toBe("levels");
    // Risk 101: a reward of 126.25 is the 1.25 minimum.
    expect(ruleOf(entry({ targetCents: 2001 + 126 }))).toBe("levels");
    expect(ruleOf(entry({ targetCents: 2001 + 127 }))).toBe("ok");
  });

  it("skips an entry with a plain reason when one share is too much", () => {
    const r = entry({}, { equityCents: 5_000, buyingPowerCents: 5_000 }); // 1% of $50 is $0.50 < $1.01
    expect(ruleOf(r)).toBe("size");
    expect(!r.ok && r.detail).toBe("1 share risks $1.01, more than your per-trade limit of $0.50.");
    const pricey = entry({ limitCents: 15_000, stopCents: 14_900, targetCents: 15_200 }, { equityCents: 1_000_000, quote: { lastCents: 15_000, bidCents: 14_999, askCents: 15_000, at: ago(1) } });
    expect(!pricey.ok && pricey.detail).toBe("1 share costs $150.00, more than the per-order maximum of $100.00.");
  });

  it("keeps cash after the fill at or above the reserve", () => {
    expect(ruleOf(entry({}, { buyingPowerCents: 10_004 }))).toBe("ok"); // 10,004 - 2,000 = 8,004 exactly
    expect(ruleOf(entry({}, { buyingPowerCents: 10_003 }))).toBe("orderValue");
    expect(ruleOf(entry({}, { buyingPowerCents: 1_000 }))).toBe("orderValue"); // below the reserve entirely
  });

  it("keeps the total order value in 24 hours under the .env ceiling", () => {
    expect(ruleOf(entry({}, { last24h: { orders: 1, orderValueCents: 21_996, realizedLossCents: 0 } }))).toBe("ok");
    expect(ruleOf(entry({}, { last24h: { orders: 1, orderValueCents: 21_997, realizedLossCents: 0 } }))).toBe("orderValue");
  });

  it("caps the order at the .env ceiling when it's below the app's limit", () => {
    const r = entry({}, {}, LIMITS, { maxOrderCents: 5_000, maxDailyOrderCents: 30_000 });
    expect(r.ok && r.order.quantity).toBe(2);
  });

  it("limits how much of the account one symbol may be", () => {
    expect(ruleOf(entry({}, { holdings: [{ symbol: "TEST", quantity: 8, marketValueCents: 16_996 }] }))).toBe("ok"); // 25,000 exactly
    expect(ruleOf(entry({}, { holdings: [{ symbol: "TEST", quantity: 8, marketValueCents: 16_997 }] }))).toBe("concentration");
  });

  it("limits the number of distinct symbols held, but allows adding to one already held", () => {
    const three = ["AAA", "BBB", "CCC"].map((symbol) => ({ symbol, quantity: 1, marketValueCents: 1_000 }));
    expect(ruleOf(entry({}, { holdings: three }))).toBe("symbolsHeld");
    expect(ruleOf(entry({}, { holdings: [...three.slice(0, 2), { symbol: "TEST", quantity: 1, marketValueCents: 2_000 }] }))).toBe("ok");
    expect(ruleOf(entry({}, { holdings: three.slice(0, 2) }))).toBe("ok");
    // A sold-out row with 0 shares doesn't count.
    expect(ruleOf(entry({}, { holdings: [...three.slice(0, 2), { symbol: "CCC", quantity: 0, marketValueCents: 0 }] }))).toBe("ok");
  });

  it("limits orders and realized loss over 24 hours", () => {
    expect(ruleOf(entry({}, { last24h: { orders: 3, orderValueCents: 0, realizedLossCents: 0 } }))).toBe("ok");
    expect(ruleOf(entry({}, { last24h: { orders: 4, orderValueCents: 0, realizedLossCents: 0 } }))).toBe("dailyLimits");
    expect(ruleOf(entry({}, { last24h: { orders: 0, orderValueCents: 0, realizedLossCents: 2_999 } }))).toBe("ok");
    expect(ruleOf(entry({}, { last24h: { orders: 0, orderValueCents: 0, realizedLossCents: 3_000 } }))).toBe("dailyLimits");
  });

  it("keeps the limit price within the collar of the last trade", () => {
    const quote = { lastCents: 2000, bidCents: 1999, askCents: 2001, at: ago(1) };
    expect(ruleOf(entry({ limitCents: 2020, targetCents: 2400 }, { quote }))).toBe("ok"); // exactly 1%
    expect(ruleOf(entry({ limitCents: 2021, targetCents: 2400 }, { quote }))).toBe("collar");
  });

  it("throttles orders in a 10-minute window", () => {
    expect(ruleOf(entry({}, { ordersLast10m: 1 }))).toBe("ok");
    expect(ruleOf(entry({}, { ordersLast10m: 2 }))).toBe("throttle");
  });

  it("needs your unexpired approval while auto-trading is off", () => {
    expect(entry({}, { approval: null })).toMatchObject({ ok: false, rule: "approval", detail: "Waiting for your approval." });
    expect(entry({}, { approval: { expiresAt: NOW } })).toMatchObject({ ok: false, rule: "approval", detail: "Your approval has expired." });
  });

  it("lets auto-trading approve within its own tighter limits, marked auto", () => {
    const r = entry({}, { approval: null, autoTrading: { on: true, entriesToday: 0 } });
    expect(r.ok && r.order).toMatchObject({ auto: true, quantity: 2 }); // $50 auto maximum
    expect(ruleOf(entry({}, { approval: null, autoTrading: { on: true, entriesToday: 1 } }))).toBe("approval");
    // Your own approval is used first, with the normal maximum.
    const yours = entry({}, { autoTrading: { on: true, entriesToday: 5 } });
    expect(yours.ok && yours.order).toMatchObject({ auto: false, quantity: 4 });
  });
});

describe("checkEntry: order and warnings", () => {
  it("reports the first failing rule in the documented order", () => {
    const everythingWrong = state({
      killSwitch: true, session: "closed", allowlist: [], eligible: false, quote: { lastCents: 1, bidCents: 0, askCents: 0, at: ago(999) },
      ordersLast10m: 99, approval: null,
    });
    expect(ruleOf(checkEntry(proposal(), everythingWrong, LIMITS, CEIL))).toBe("killSwitch");
    expect(ruleOf(checkEntry(proposal(), { ...everythingWrong, killSwitch: false }, LIMITS, CEIL))).toBe("session");
    expect(ENTRY_RULES.indexOf("killSwitch")).toBeLessThan(ENTRY_RULES.indexOf("approval"));
  });

  it("warns about a wash sale without blocking", () => {
    const r = entry({}, { soldAtLossLast30d: ["TEST"] });
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([expect.objectContaining({ kind: "washSale" })]);
    expect(entry({}, { soldAtLossLast30d: ["TEST"], eligible: false }).warnings).toHaveLength(1);
    expect(entry({}, { soldAtLossLast30d: ["OTHR"] }).warnings).toEqual([]);
  });
});

describe("limits: editable later", () => {
  it("uses the agreed starting values when nothing is stored", () => {
    expect(LIMITS).toEqual({ ok: true, limits: DEFAULT_LIMITS });
    expect(DEFAULT_LIMITS).toMatchObject({ riskPerTradeBps: 100, maxOrderCents: 10_000, maxSymbolsHeld: 3, minRewardToRisk: 1.25, earningsBlackoutDays: 7, maxEarningsAgeDays: 4 });
  });

  it("applies a stored edit, and the checklist follows it", () => {
    const four = resolveLimits({ maxSymbolsHeld: 4 });
    const three = ["AAA", "BBB", "CCC"].map((symbol) => ({ symbol, quantity: 1, marketValueCents: 1_000 }));
    expect(ruleOf(entry({}, { holdings: three }, four))).toBe("ok");
    const half = resolveLimits({ riskPerTradeBps: 50, maxOrderCents: 50_000 });
    expect(entry({}, {}, half, { maxOrderCents: 50_000, maxDailyOrderCents: 100_000 })).toMatchObject({ ok: true, order: { quantity: 4 } }); // $5 / $1.01
  });

  it("rejects unknown keys, out-of-range values and inconsistent sets instead of falling back", () => {
    expect(resolveLimits({ maxOpenPositions: 3 }).ok).toBe(false);
    expect(resolveLimits({ riskPerTradeBps: 0 }).ok).toBe(false);
    expect(resolveLimits({ riskPerTradeBps: 1.5 }).ok).toBe(false);
    expect(resolveLimits({ minRewardToRisk: Number.NaN }).ok).toBe(false);
    expect(resolveLimits({ maxSpreadBpsExtended: 60 }).ok).toBe(false); // looser than regular hours
    expect(resolveLimits({ autoMaxOrderCents: 20_000 }).ok).toBe(false); // above the normal maximum
    expect(resolveLimits({ earningsBlackoutDays: 0 }).ok).toBe(false);
    expect(resolveLimits({ earningsBlackoutDays: 15 }).ok).toBe(false); // longer than the fetch can cover
    expect(resolveLimits({ maxEarningsAgeDays: 8 }).ok).toBe(false);
    expect(resolveLimits({ earningsBlackoutDays: 14, maxEarningsAgeDays: 7 }).ok).toBe(true);
    expect(resolveLimits("not an object").ok).toBe(false);
    expect(resolveLimits(null).ok).toBe(false);
  });

  it("never lets a limit go above the .env ceiling", () => {
    const high = resolveLimits({ maxOrderCents: 1_000_000, autoMaxOrderCents: 1_000_000 });
    expect(high.ok && effectiveOrderMax(high.limits, CEIL, false)).toBe(10_000);
    expect(high.ok && effectiveOrderMax(high.limits, CEIL, true)).toBe(10_000);
    const r = entry({}, { equityCents: 10_000_000, buyingPowerCents: 10_000_000 }, high);
    expect(r.ok && r.order.valueCents).toBeLessThanOrEqual(CEIL.maxOrderCents);
  });

  it("reads the ceilings from .env, or none when either is missing", () => {
    expect(ceilingsFrom({ DAWN_MAX_ORDER_USD: 100, DAWN_MAX_DAILY_ORDER_USD: 300 })).toEqual({ maxOrderCents: 10_000, maxDailyOrderCents: 30_000 });
    expect(ceilingsFrom({ DAWN_MAX_ORDER_USD: 100 })).toBeNull();
    expect(ceilingsFrom({})).toBeNull();
    const env = parseEnv({ DATABASE_URL: "file:./x.db", DAWN_MAX_ORDER_USD: "100", DAWN_MAX_DAILY_ORDER_USD: "300" });
    expect(ceilingsFrom(env)).toEqual({ maxOrderCents: 10_000, maxDailyOrderCents: 30_000 });
    expect(() => parseEnv({ DATABASE_URL: "file:./x.db", DAWN_MAX_ORDER_USD: "-1" })).toThrow(/DAWN_MAX_ORDER_USD/);
    expect(() => parseEnv({ DATABASE_URL: "file:./x.db", DAWN_MAX_DAILY_ORDER_USD: "lots" })).toThrow(/DAWN_MAX_DAILY_ORDER_USD/);
  });
});

// ---- Exits ----

const exitP = (o: Partial<ExitProposal> = {}): ExitProposal => ({ symbol: "TEST", quantity: 4, limitCents: 1890, reason: "stop", stopCents: 1900, targetCents: 2200, ...o });
const exitS = (o: Partial<ExitState> = {}): ExitState => ({
  now: NOW, symbolTradable: true, heldQuantity: 4, exitOrderOpen: false,
  quote: { lastCents: 1895, bidCents: 1894, askCents: 1896, at: ago(1) }, ...o,
});
const exitRule = (r: ReturnType<typeof checkExit>) => (r.ok ? "ok" : r.rule);

describe("checkExit", () => {
  it("approves a stop exit the quote confirms", () => {
    expect(checkExit(exitP(), exitS(), LIMITS)).toEqual({ ok: true, order: { symbol: "TEST", side: "sell", quantity: 4, limitCents: 1890 } });
  });

  it("approves a target exit the quote confirms", () => {
    const quote = { lastCents: 2210, bidCents: 2209, askCents: 2211, at: ago(1) };
    expect(exitRule(checkExit(exitP({ reason: "target", limitCents: 2205 }), exitS({ quote }), LIMITS))).toBe("ok");
  });

  it("checks each exit rule", () => {
    expect(exitRule(checkExit(exitP({ quantity: 1.5 }), exitS(), LIMITS))).toBe("input");
    expect(exitRule(checkExit(exitP(), exitS(), resolveLimits({ collarBps: 0 })))).toBe("limits");
    expect(exitRule(checkExit(exitP(), exitS({ heldQuantity: 0 }), LIMITS))).toBe("held");
    expect(exitRule(checkExit(exitP({ quantity: 5 }), exitS(), LIMITS))).toBe("quantity");
    expect(exitRule(checkExit(exitP({ quantity: 0 }), exitS(), LIMITS))).toBe("quantity");
    expect(exitRule(checkExit(exitP(), exitS({ symbolTradable: false }), LIMITS))).toBe("session");
    expect(exitRule(checkExit(exitP(), exitS({ quote: { lastCents: 1895, bidCents: 1894, askCents: 1896, at: ago(60) } }), LIMITS))).toBe("quote");
    expect(exitRule(checkExit(exitP(), exitS({ quote: { lastCents: 1901, bidCents: 1900, askCents: 1902, at: ago(1) } }), LIMITS))).toBe("crossed");
    expect(exitRule(checkExit(exitP({ reason: "target" }), exitS(), LIMITS))).toBe("crossed");
    expect(exitRule(checkExit(exitP({ limitCents: 1800 }), exitS(), LIMITS))).toBe("collar");
    expect(exitRule(checkExit(exitP(), exitS({ exitOrderOpen: true }), LIMITS))).toBe("duplicate");
  });

  it("allows selling part of a position", () => {
    expect(exitRule(checkExit(exitP({ quantity: 1 }), exitS(), LIMITS))).toBe("ok");
  });
});

// ---- Properties ----

const cents = (max: number) => fc.integer({ min: 0, max });
/** True about once in n runs, and its opposite: fc.boolean() has no weighting. */
const rarely = (n: number) => fc.integer({ min: 1, max: n }).map((v) => v === 1);
const usually = (n: number) => rarely(n).map((v) => !v);
const symbol = fc.constantFrom("AAA", "BBB", "CCC", "DDD", "TEST");
const limitsArb: fc.Arbitrary<RiskLimits> = fc
  .record({
    riskPerTradeBps: fc.integer({ min: 1, max: 500 }),
    maxOrderCents: fc.integer({ min: 100, max: 200_000 }),
    maxPositionBps: fc.integer({ min: 100, max: 10_000 }),
    maxSymbolsHeld: fc.integer({ min: 1, max: 5 }),
    maxDailyLossBps: fc.integer({ min: 1, max: 1_000 }),
    maxOrdersPer24h: fc.integer({ min: 1, max: 10 }),
    maxOrdersPer10m: fc.integer({ min: 1, max: 5 }),
    collarBps: fc.integer({ min: 1, max: 500 }),
    maxQuoteAgeSeconds: fc.integer({ min: 1, max: 60 }),
    maxSpreadBpsRegular: fc.integer({ min: 10, max: 500 }),
    maxSpreadBpsExtended: fc.integer({ min: 1, max: 500 }),
    minRewardToRisk: fc.double({ min: 1, max: 4, noNaN: true }),
    autoMaxOrderCents: fc.integer({ min: 100, max: 200_000 }),
    autoMaxEntriesPerDay: fc.integer({ min: 1, max: 3 }),
    earningsBlackoutDays: fc.integer({ min: 1, max: 14 }),
    maxEarningsAgeDays: fc.integer({ min: 1, max: 7 }),
  })
  .map((l) => ({ ...l, maxSpreadBpsExtended: Math.min(l.maxSpreadBpsExtended, l.maxSpreadBpsRegular), autoMaxOrderCents: Math.min(l.autoMaxOrderCents, l.maxOrderCents) }));

// Accounts and proposals built around the drawn limits: each value usually
// lands inside its limit and sometimes outside, so a fair share pass and the
// properties aren't checked only against rejections.
const mostly = <T,>(inside: fc.Arbitrary<T>, outside: fc.Arbitrary<T>) =>
  fc.oneof({ weight: 6, arbitrary: inside }, { weight: 1, arbitrary: outside });

const TODAY = etDate(NOW);

const scenario = limitsArb.chain((limits) =>
  fc
    .record({
      ceilings: fc.option(
        fc.record({
          maxOrderCents: mostly(fc.integer({ min: limits.maxOrderCents, max: 300_000 }), fc.integer({ min: 1, max: 300_000 })),
          maxDailyOrderCents: mostly(fc.integer({ min: 100_000, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 })),
        }),
        { freq: 20 },
      ),
      symbol,
      price: fc.integer({ min: 100, max: 50_000 }),
      halfSpreadBps: mostly(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 300 })),
      limitOffset: mostly(fc.double({ min: -1, max: 1, noNaN: true }), fc.double({ min: -4, max: 4, noNaN: true })), // in collars
      stopBps: fc.integer({ min: 50, max: 1_500 }),
      extraReward: mostly(fc.double({ min: 0.01, max: 2, noNaN: true }), fc.double({ min: -1, max: 2, noNaN: true })),
      quoteAge: mostly(fc.integer({ min: 0, max: limits.maxQuoteAgeSeconds }), fc.integer({ min: -30, max: 120 })),
      session: fc.constantFrom<EntryState["session"]>("regular", "regular", "regular", "regular", "extended", "overnight", "closed"),
      enabled: fc.record({ extended: fc.boolean(), overnight: fc.boolean() }),
      killSwitch: rarely(15),
      tradable: usually(15),
      onAllowlist: usually(15),
      eligible: usually(15),
      earnings: fc.option(
        fc.record({
          ageHours: mostly(fc.integer({ min: 0, max: limits.maxEarningsAgeDays * 24 }), fc.integer({ min: -48, max: 240 })),
          fromOffset: mostly(fc.integer({ min: -7, max: 0 }), fc.integer({ min: -7, max: 5 })),
          throughOffset: mostly(fc.integer({ min: limits.earningsBlackoutDays, max: 23 }), fc.integer({ min: 0, max: 23 })),
          reports: fc.array(mostly(fc.integer({ min: limits.earningsBlackoutDays + 1, max: 40 }), fc.integer({ min: -10, max: 20 })), { maxLength: 2 }),
        }),
        { freq: 20 },
      ),
      equityCents: fc.integer({ min: 1_000, max: 3_000_000 }),
      buyingPowerShare: mostly(fc.double({ min: 0.3, max: 1, noNaN: true }), fc.double({ min: 0, max: 0.3, noNaN: true })),
      reserveCents: cents(10_000),
      holdings: fc.array(fc.record({ symbol, quantity: fc.integer({ min: 0, max: 50 }), marketValueCents: cents(200_000) }), { maxLength: limits.maxSymbolsHeld + 1 }),
      orders24: mostly(fc.integer({ min: 0, max: limits.maxOrdersPer24h - 1 }), fc.integer({ min: 0, max: 12 })),
      value24: mostly(cents(50_000), cents(1_000_000)),
      lossShare: mostly(fc.constant(0), fc.double({ min: 0, max: 0.2, noNaN: true })),
      orders10m: mostly(fc.integer({ min: 0, max: limits.maxOrdersPer10m - 1 }), fc.integer({ min: 0, max: 6 })),
      approval: fc.option(fc.integer({ min: -3_600, max: 3_600 }), { freq: 4 }),
      auto: fc.boolean(),
      autoToday: mostly(fc.integer({ min: 0, max: limits.autoMaxEntriesPerDay - 1 }), fc.integer({ min: 0, max: 4 })),
    })
    .map((x) => {
      const half = Math.floor((x.price * x.halfSpreadBps) / 10_000);
      const limitCents = Math.max(1, x.price + Math.trunc((x.price * limits.collarBps * x.limitOffset) / 10_000));
      const risk = Math.max(1, Math.round((limitCents * x.stopBps) / 10_000));
      const reward = Math.ceil(risk * (limits.minRewardToRisk + x.extraReward));
      const p: EntryProposal = { symbol: x.symbol, limitCents, stopCents: limitCents - risk, targetCents: limitCents + reward };
      const s: EntryState = {
        now: NOW, killSwitch: x.killSwitch, session: x.session, enabledSessions: x.enabled, symbolTradable: x.tradable,
        allowlist: x.onAllowlist ? ["AAA", "BBB", "CCC", "DDD", "TEST"] : ["ZZZ"], eligible: x.eligible,
        earnings: x.earnings && {
          fetchedAt: new Date(NOW.getTime() - x.earnings.ageHours * 3_600_000),
          coveredFrom: addDays(TODAY, x.earnings.fromOffset),
          coveredThrough: addDays(TODAY, x.earnings.throughOffset),
          reportDates: x.earnings.reports.map((d) => addDays(TODAY, d)),
        },
        quote: { lastCents: x.price, bidCents: x.price - half, askCents: x.price + half, at: ago(x.quoteAge) },
        equityCents: x.equityCents, buyingPowerCents: Math.floor(x.equityCents * x.buyingPowerShare), reserveCents: x.reserveCents, holdings: x.holdings,
        last24h: { orders: x.orders24, orderValueCents: x.value24, realizedLossCents: Math.floor(x.equityCents * x.lossShare) }, ordersLast10m: x.orders10m,
        approval: x.approval === null ? null : { expiresAt: new Date(NOW.getTime() + x.approval * 1000) },
        autoTrading: { on: x.auto, entriesToday: x.autoToday }, soldAtLossLast30d: [],
      };
      return { p, s, limits, ceilings: x.ceilings };
    }),
);

describe("checkEntry (properties)", () => {
  it("never approves an order that breaks a limit, a ceiling or the reserve", () => {
    let approved = 0;
    fc.assert(
      fc.property(scenario, ({ p, s, limits, ceilings }) => {
        const r = checkEntry(p, s, { ok: true, limits }, ceilings);
        if (!r.ok) return;
        approved++;
        const o = r.order;
        expect(ceilings).not.toBeNull();
        const c = ceilings!;
        // Whole shares, at least one, at the proposed price.
        expect(Number.isSafeInteger(o.quantity) && o.quantity >= 1).toBe(true);
        expect(o.limitCents).toBe(p.limitCents);
        expect(o.valueCents).toBe(o.quantity * o.limitCents);
        // Value: under the per-order maximum (auto's own when auto), the ceiling, and the cash above the reserve.
        expect(o.valueCents).toBeLessThanOrEqual(Math.min(o.auto ? limits.autoMaxOrderCents : limits.maxOrderCents, c.maxOrderCents));
        expect(o.valueCents).toBeLessThanOrEqual(s.buyingPowerCents - s.reserveCents);
        expect(s.last24h.orderValueCents + o.valueCents).toBeLessThanOrEqual(c.maxDailyOrderCents);
        // Risk if stopped out stays within the per-trade share of equity.
        expect(o.quantity * (p.limitCents - p.stopCents) * 10_000).toBeLessThanOrEqual(s.equityCents * limits.riskPerTradeBps);
        // Concentration and distinct symbols.
        const held = s.holdings.filter((h) => h.symbol === p.symbol && h.quantity > 0).reduce((a, h) => a + h.marketValueCents, 0);
        expect((held + o.valueCents) * 10_000).toBeLessThanOrEqual(s.equityCents * limits.maxPositionBps);
        const symbols = new Set(s.holdings.filter((h) => h.quantity > 0).map((h) => h.symbol));
        expect(symbols.has(p.symbol) || symbols.size < limits.maxSymbolsHeld).toBe(true);
        // The gates before sizing.
        expect(s.killSwitch).toBe(false);
        expect(s.allowlist).toContain(p.symbol);
        expect(s.eligible && s.symbolTradable).toBe(true);
        // Earnings: a fresh calendar covering the whole window, with no report in it.
        expect(s.earnings).not.toBeNull();
        const e = s.earnings!;
        const end = addDays(TODAY, limits.earningsBlackoutDays);
        expect(s.now.getTime() - e.fetchedAt.getTime()).toBeLessThanOrEqual(limits.maxEarningsAgeDays * DAY_MS);
        expect(e.coveredFrom <= TODAY && e.coveredThrough >= end).toBe(true);
        expect(e.reportDates.some((d) => d >= TODAY && d <= end)).toBe(false);
        expect(s.session === "regular" || (s.session !== "closed" && s.enabledSessions[s.session])).toBe(true);
        expect(s.now.getTime() - s.quote.at.getTime()).toBeLessThanOrEqual(limits.maxQuoteAgeSeconds * 1000);
        // Levels, collar, counts.
        expect(s.quote.lastCents).toBeGreaterThan(p.stopCents);
        expect(p.targetCents - p.limitCents).toBeGreaterThanOrEqual(limits.minRewardToRisk * (p.limitCents - p.stopCents));
        expect(Math.abs(p.limitCents - s.quote.lastCents) * 10_000).toBeLessThanOrEqual(limits.collarBps * s.quote.lastCents);
        expect(s.last24h.orders).toBeLessThan(limits.maxOrdersPer24h);
        expect(s.ordersLast10m).toBeLessThan(limits.maxOrdersPer10m);
        expect(s.last24h.realizedLossCents * 10_000).toBeLessThan(s.equityCents * limits.maxDailyLossBps + 10_000);
        // Approval: yours and unexpired, or auto-trading within its daily count.
        const yours = s.approval !== null && s.approval.expiresAt > s.now;
        expect(o.auto).toBe(!yours);
        if (o.auto) expect(s.autoTrading.on && s.autoTrading.entriesToday < limits.autoMaxEntriesPerDay).toBe(true);
      }),
      { numRuns: 5_000 },
    );
    // Guard against a vacuous pass: enough generated entries must be approved.
    expect(approved).toBeGreaterThan(100);
  });

  it("never throws and always names a known rule, whatever the input", () => {
    const wild = fc.oneof(fc.integer(), fc.double(), fc.constant(Number.NaN), fc.constant(-1), fc.constant(Number.MAX_SAFE_INTEGER));
    fc.assert(
      fc.property(scenario, wild, wild, wild, ({ p, s, limits, ceilings }, a, b, c) => {
        const r = checkEntry({ ...p, limitCents: a }, { ...s, equityCents: b, buyingPowerCents: c }, { ok: true, limits }, ceilings);
        if (!r.ok) expect(ENTRY_RULES).toContain(r.rule);
        else expect(Number.isSafeInteger(r.order.valueCents)).toBe(true);
      }),
      { numRuns: 2_000 },
    );
  });

  it("gives the same answer for the same inputs", () => {
    fc.assert(
      fc.property(scenario, ({ p, s, limits, ceilings }) => {
        expect(checkEntry(p, s, { ok: true, limits }, ceilings)).toEqual(checkEntry(p, s, { ok: true, limits }, ceilings));
      }),
      { numRuns: 300 },
    );
  });

  it("never approves anything without the .env ceilings", () => {
    fc.assert(
      fc.property(scenario, ({ p, s, limits }) => {
        expect(checkEntry(p, s, { ok: true, limits }, null).ok).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});

describe("checkExit (properties)", () => {
  it("never sells more than held, and only when the quote confirms the exit inside the collar", () => {
    let approved = 0;
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 20 }), fc.integer({ min: 0, max: 25 }), fc.integer({ min: 100, max: 50_000 }),
        fc.integer({ min: -300, max: 300 }), fc.integer({ min: -300, max: 300 }), fc.constantFrom("stop" as const, "target" as const),
        fc.integer({ min: 0, max: 30 }), rarely(8), limitsArb,
        (held, qty, last, levelBps, limitBps, reason, age, open, limits) => {
          const level = last + Math.round((last * levelBps) / 10_000);
          const p = { symbol: "TEST", quantity: qty, limitCents: Math.max(1, last + Math.round((last * limitBps) / 10_000)), reason, stopCents: level, targetCents: level };
          const s = { now: NOW, symbolTradable: true, heldQuantity: held, exitOrderOpen: open, quote: { lastCents: last, bidCents: last, askCents: last, at: ago(age) } };
          const r = checkExit(p, s, { ok: true, limits });
          if (!r.ok) return;
          approved++;
          expect(r.order.quantity).toBeGreaterThanOrEqual(1);
          expect(r.order.quantity).toBeLessThanOrEqual(held);
          expect(open).toBe(false);
          expect(reason === "stop" ? last <= p.stopCents : last >= p.targetCents).toBe(true);
          expect(Math.abs(r.order.limitCents - last) * 10_000).toBeLessThanOrEqual(limits.collarBps * last);
        },
      ),
      { numRuns: 3_000 },
    );
    expect(approved).toBeGreaterThan(50);
  });
});
