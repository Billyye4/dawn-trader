// Approvals: when a suggestion expires, what can be approved, and what ends an
// approval. Every account, price, PIN and symbol is made up.

import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { approvalCeilings, checkApproval, MAX_DATA_AGE_MS } from "@/lib/approvals/check";
import { answerDay, expiresAt, isExpired, timeLeft } from "@/lib/approvals/expiry";
import { loadInbox, loadWaiting, tabOf } from "@/lib/approvals/inbox";
import { answerPractice, approve, liveApproval, openApprovals, reject, withdraw } from "@/lib/approvals/store";
import { readKillSwitch, turnOff, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, CEILINGS, NOW, ORDER, PIN, racing, reset, setTheme } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
const CLOSE = new Date("2027-01-05T21:00:00Z"); // 4 PM ET that day
const later = (ms: number, from = NOW) => new Date(from.getTime() + ms);
const load = (id: number) => db.suggestion.findUniqueOrThrow({ where: { id }, include: { run: true } });
const check = async (id: number, now = NOW, ceilings: typeof CEILINGS | null = CEILINGS) => checkApproval(db, await load(id), await openApprovals(db, now), ceilings, now);
const yes = (id: number, o: { pin?: unknown; now?: Date; shown?: typeof ORDER; ceilings?: typeof CEILINGS | null; on?: typeof db } = {}) =>
  approve(o.on ?? db, id, o.shown ?? ORDER, "pin" in o ? o.pin : PIN, o.ceilings === undefined ? CEILINGS : o.ceilings, o.now ?? NOW);
const rules = async () => (await db.riskEvent.findMany({ orderBy: { id: "asc" } })).map((e) => e.rule);

beforeEach(async () => {
  await reset(db);
  await addStock(db, "TEST");
  await addAccount(db);
});

describe("when a suggestion expires", () => {
  it.each([
    ["the morning run", "2027-01-05T13:30:00Z", "2027-01-05T21:00:00Z"],
    ["one second before the close", "2027-01-05T20:59:59Z", "2027-01-05T21:00:00Z"],
    ["exactly at the close", "2027-01-05T21:00:00Z", "2027-01-06T21:00:00Z"],
    ["late at night in ET", "2027-01-06T04:30:00Z", "2027-01-06T21:00:00Z"],
    ["Friday after the close, over the weekend", "2027-01-08T22:00:00Z", "2027-01-11T21:00:00Z"],
    ["a Saturday before a holiday Monday", "2027-01-16T17:00:00Z", "2027-01-19T21:00:00Z"],
    ["a short day", "2026-12-24T14:00:00Z", "2026-12-24T18:00:00Z"],
    ["a short day, after its 1 PM close", "2026-12-24T18:00:00Z", "2026-12-28T21:00:00Z"],
    ["summer time", "2027-07-06T13:30:00Z", "2027-07-06T20:00:00Z"],
  ])("%s", (_name, made, ends) => {
    expect(expiresAt(new Date(made)).toISOString()).toBe(new Date(ends).toISOString());
  });

  it("ends to the second, and always after it was made", () => {
    expect(isExpired(NOW, later(-1, CLOSE))).toBe(false);
    expect(isExpired(NOW, CLOSE)).toBe(true);
    fc.assert(fc.property(fc.date({ min: new Date("2026-01-01"), max: new Date("2028-12-15"), noInvalidDate: true }), (made) => {
      const end = expiresAt(made);
      return end > made && end.getTime() - made.getTime() < 7 * 86_400_000 && answerDay(made) <= end.toISOString().slice(0, 10);
    }));
  });

  it("says how long is left", () => {
    expect(timeLeft(CLOSE, NOW)).toBe("3 h 30 m left");
    expect(timeLeft(later(12 * 60_000), NOW)).toBe("12 m left");
    expect(timeLeft(later(59_000), NOW)).toBe("under a minute left");
  });
});

describe("what can be approved", () => {
  it("works out the exact order against the account now", async () => {
    const r = await check((await addPick(db)).id);
    expect(r).toMatchObject({ ok: true, order: { symbol: "TEST", ...ORDER, valueCents: 8004, stopCents: 1801, targetCents: 2301, riskCents: 800, equityShareBps: 800 } });
    const marks = Object.fromEntries(r.marks.map((m) => [m.rule, m.mark]));
    expect(marks).toMatchObject({ killSwitch: "passed", session: "assumed", approval: "assumed", size: "passed" });
  });

  it.each([
    ["the kill switch", "killSwitch", () => turnOn(db, "you", NOW)],
    ["a stale price", "stale", () => db.quote.updateMany({ data: { ts: later(-MAX_DATA_AGE_MS - 1) } })],
    ["no price", "stale", () => db.quote.deleteMany()],
    ["a price from the future", "stale", () => db.quote.updateMany({ data: { ts: later(60_000) } })],
    ["a stale account", "stale", () => db.portfolioSnapshot.updateMany({ data: { ts: later(-MAX_DATA_AGE_MS - 1) } })],
    ["no account", "stale", () => db.portfolioSnapshot.deleteMany()],
    ["a price with no ask", "quote", () => db.quote.updateMany({ data: { ask: null } })],
    ["a price with no bid", "quote", () => db.quote.updateMany({ data: { bid: null } })],
    ["leaving the watchlist", "allowlist", () => db.symbol.updateMany({ data: { onWatchlist: false } })],
    ["a screen that didn't pass it", "eligible", () => db.screenResult.updateMany({ data: { eligible: false } })],
    ["no screen result", "eligible", () => db.screenResult.deleteMany()],
    ["an earnings report this week", "earnings", () => db.earningsEvent.create({ data: { symbol: "TEST", reportDate: "2027-01-08", verified: true, fetchedAt: NOW } })],
    ["a price below the stop", "levels", () => db.quote.updateMany({ data: { last: 18, bid: 17.99, ask: 18.02 } })],
    ["a tiny account", "size", () => db.portfolioSnapshot.updateMany({ data: { accountValue: 100 } })],
    ["not enough cash", "orderValue", () => db.portfolioSnapshot.updateMany({ data: { buyingPower: 60 } })],
    ["a buy earlier today", "dayTrades", () => db.brokerOrder.create({ data: { brokerId: "made-up", symbol: "TEST", side: "buy", quantity: 1, state: "filled", createdAt: later(-3_600_000), firstSeenAt: NOW, lastSeenAt: NOW, placedByDawn: true } })],
    ["a damaged limit", "limits", () => db.riskLimitChange.create({ data: { requestedAt: later(-9e6), effectiveAt: later(-9e6), key: "nonsense", oldValue: 1, newValue: 1, riskier: false } })],
  ])("is blocked by %s, and records why", async (_name, rule, change) => {
    await setFirstPin(db, PIN, NOW);
    const { id } = await addPick(db);
    await change();
    expect(await check(id)).toMatchObject({ ok: false, rule });
    expect(await yes(id)).toMatchObject({ ok: false, message: expect.stringMatching(/^Not approved\. /) });
    expect(await rules()).toEqual([rule]);
    expect(await db.approval.count()).toBe(0);
    expect(await liveApproval(db, id, NOW)).toBeNull();
  });

  it("takes data exactly at the age limit", async () => {
    await db.quote.updateMany({ data: { ts: later(-MAX_DATA_AGE_MS) } });
    await db.portfolioSnapshot.updateMany({ data: { ts: later(-MAX_DATA_AGE_MS) } });
    expect((await check((await addPick(db)).id)).ok).toBe(true);
  });

  it("never without the .env ceilings, except on a demo database", async () => {
    const { id } = await addPick(db);
    expect(await check(id, NOW, null)).toMatchObject({ ok: false, rule: "ceilings" });
    expect(approvalCeilings({ DATABASE_URL: "file:C:/somewhere/dawn.db" })).toBeNull();
    expect(approvalCeilings({ DATABASE_URL: "file:C:/somewhere/dawn.db", DAWN_MAX_ORDER_USD: 50 })).toBeNull();
    expect(approvalCeilings({ DATABASE_URL: "file:C:/somewhere/dawn.db", DAWN_MAX_ORDER_USD: 50, DAWN_MAX_DAILY_ORDER_USD: 80 })).toEqual({ maxOrderCents: 5000, maxDailyOrderCents: 8000 });
    expect(approvalCeilings({ DATABASE_URL: "file:./data/demo.db" })).toEqual(CEILINGS);
  });

  it.each([["a research pick", { policy: "screen-only" }], ["a pick with an unknown policy", { policy: "something-new" }], ["a baseline", { source: "random" }], ["the strongest-trend baseline", { source: "strongest_trend" }]])(
    "never %s, even with a forged request and the right PIN", async (_name, over) => {
      await setFirstPin(db, PIN, NOW);
      const { id } = await addPick(db, over);
      expect((await yes(id)).ok).toBe(false);
      expect((await reject(db, id, null, NOW)).ok).toBe(false);
      expect(await db.approval.count()).toBe(0);
      // Even a row written straight into the database can't be sent.
      await db.approval.create({ data: { suggestionId: id, decision: "approved", decidedAt: NOW, expiresAt: CLOSE, symbol: "TEST", ...ORDER, stopCents: 1801, targetCents: 2301, switchId: 0 } });
      expect(await liveApproval(db, id, NOW)).toBeNull();
    });
});

describe("approving", () => {
  let id: number;
  beforeEach(async () => { await setFirstPin(db, PIN, NOW); id = (await addPick(db)).id; });

  it("stores the exact order, and says nothing was sent", async () => {
    expect(await yes(id)).toEqual({ ok: true, message: "Approved. Nothing was sent: Dawn can't place orders yet." });
    expect(await liveApproval(db, id, NOW)).toEqual({ suggestionId: id, symbol: "TEST", ...ORDER, stopCents: 1801, targetCents: 2301, switchId: 0, expiresAt: CLOSE });
    expect(await db.brokerOrder.count()).toBe(0);
  });

  it.each([["wrong", "111111", /Wrong PIN/], ["missing", null, /6 to 12 digits/], ["not text", 482916, /6 to 12 digits/]])("refuses a %s PIN", async (_name, pin, message) => {
    const r = await yes(id, { pin });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(message);
    expect(await db.approval.count()).toBe(0);
  });

  it("refuses with no PIN set, and while it's locked", async () => {
    for (let i = 0; i < 5; i++) await yes(id, { pin: "111111" });
    expect((await yes(id)).message).toMatch(/Too many wrong PINs/);
    await db.pinCredential.deleteMany();
    expect((await yes(id)).message).toMatch(/Set a PIN first, in Settings/);
    expect(await db.approval.count()).toBe(0);
  });

  it("refuses an order that isn't the one on your screen, without using up a PIN try", async () => {
    for (const shown of [{ ...ORDER, quantity: 5 }, { ...ORDER, limitCents: 2002 }]) {
      expect((await yes(id, { shown, pin: "111111" })).message).toMatch(/the order changed/);
    }
    expect(await rules()).toEqual(["changed", "changed"]);
    expect(await db.securityEvent.count({ where: { kind: "pin-wrong" } })).toBe(0);
    await db.quote.updateMany({ data: { last: 20.1, bid: 20.09, ask: 20.11 } });
    expect((await yes(id)).ok).toBe(false);
    expect((await yes(id, { shown: { quantity: 4, limitCents: 2011 } })).ok).toBe(true);
  });

  it("refuses once it has expired, to the second", async () => {
    const quoteAt = later(-60_000, CLOSE);
    await db.quote.updateMany({ data: { ts: quoteAt } });
    await db.portfolioSnapshot.updateMany({ data: { ts: quoteAt } });
    expect((await yes(id, { now: CLOSE })).message).toMatch(/expired/);
    expect((await reject(db, id, null, CLOSE)).message).toMatch(/expired/);
    expect(await yes(id, { now: later(-1000, CLOSE) })).toMatchObject({ ok: true });
    expect(await liveApproval(db, id, CLOSE)).toBeNull();
  });

  it("answers each suggestion once, however fast you click", async () => {
    const both = await Promise.all([yes(id), yes(id)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect((await yes(id)).message).toMatch(/already answered/);
    expect((await reject(db, id, null, NOW)).message).toMatch(/already answered/);
    expect(await db.approval.count()).toBe(1);
  });

  it("refuses an unknown suggestion", async () => {
    expect((await yes(999_999)).ok).toBe(false);
    expect((await reject(db, 999_999, null, NOW)).ok).toBe(false);
    expect((await withdraw(db, 999_999, NOW)).ok).toBe(false);
  });

  it("refuses when the kill switch turns on while you're approving", async () => {
    const r = await yes(id, { on: racing(db, () => turnOn(db, "you", NOW)) });
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/kill switch is on/) });
    expect(await db.approval.count()).toBe(0);
    expect(await rules()).toEqual(["killSwitch"]);
  });

  it("refuses when the price moves while you're approving", async () => {
    const r = await yes(id, { on: racing(db, () => db.quote.updateMany({ data: { ask: 20.02 } })) });
    expect(r.message).toMatch(/the order changed/);
    expect(await db.approval.count()).toBe(0);
  });
});

describe("more than one approval", () => {
  beforeEach(async () => { await setFirstPin(db, PIN, NOW); });

  it("allows one open order per stock, even at the same moment", async () => {
    const [a, b] = [await addPick(db), await addPick(db)];
    const r = await yes(a.id, { on: racing(db, () => yes(b.id)) });
    expect(r.message).toMatch(/already approved an order for TEST/);
    expect((await openApprovals(db, NOW)).map((o) => o.suggestionId)).toEqual([b.id]);
    await withdraw(db, b.id, NOW);
    expect((await yes(a.id)).ok).toBe(true);
  });

  it("counts approved orders against cash, symbols held, day trades and the daily ceiling", async () => {
    await addStock(db, "OTHR");
    const [a, b] = [await addPick(db), await addPick(db, { symbol: "OTHR" })];
    expect((await yes(a.id)).ok).toBe(true);
    expect((await check(b.id)).ok).toBe(true);
    expect(await check(b.id, NOW, { maxOrderCents: 10_000, maxDailyOrderCents: 16_007 })).toMatchObject({ rule: "orderValue" });
    expect((await check(b.id, NOW, { maxOrderCents: 10_000, maxDailyOrderCents: 16_008 })).ok).toBe(true);
    await db.portfolioSnapshot.updateMany({ data: { buyingPower: 150 } }); // $80.04 already promised, $20 reserved
    expect(await check(b.id)).toMatchObject({ rule: "orderValue", detail: expect.stringMatching(/only \$49\.96/) });
    await db.portfolioSnapshot.updateMany({ data: { buyingPower: 50 } }); // less than promised: not enough cash, not "bad data"
    expect(await check(b.id)).toMatchObject({ rule: "orderValue" });
    await db.portfolioSnapshot.updateMany({ data: { buyingPower: 500 } });
    const set = (key: string, newValue: number) => db.riskLimitChange.create({ data: { requestedAt: NOW, effectiveAt: NOW, key, oldValue: 3, newValue, riskier: false } });
    await set("maxDayTrades", 1);
    expect(await check(b.id)).toMatchObject({ rule: "dayTrades" });
    await set("maxSymbolsHeld", 1);
    expect(await check(b.id)).toMatchObject({ rule: "symbolsHeld" });
  });
});

describe("the limit on one stock theme", () => {
  const limit = (newValue: number) => db.riskLimitChange.create({ data: { requestedAt: NOW, effectiveAt: NOW, key: "maxThemeBps", oldValue: 5_000, newValue, riskier: false } });
  const hold = (symbol: string, marketValue: number) => db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1000, cash: 500, buyingPower: 500, positions: { create: [{ symbol, quantity: 1, marketValue }] } } });

  it("counts what the account holds, to the cent", async () => {
    const pick = await addPick(db); // $80.04
    await setTheme(db, "HELDX", "other");
    await hold("HELDX", 419.96);
    expect((await check(pick.id)).ok).toBe(true);
    await db.position.updateMany({ data: { marketValue: 419.97 } });
    expect(await check(pick.id)).toMatchObject({ rule: "theme", detail: "Other would be 50.01% of the account, over your limit of 50%. It already includes HELDX." });
    await setTheme(db, "HELDX", "energy");
    expect((await check(pick.id)).ok).toBe(true);
  });

  it("counts an approved order that hasn't been sent, and frees it when it's withdrawn", async () => {
    await setFirstPin(db, PIN, NOW);
    await addStock(db, "OTHR");
    await limit(1_600); // room for one order of $80.04, not two
    const [a, b] = [await addPick(db), await addPick(db, { symbol: "OTHR" })];
    expect((await yes(a.id)).ok).toBe(true);
    expect(await check(b.id)).toMatchObject({ rule: "theme", detail: expect.stringContaining("16.01% of the account, over your limit of 16%. It already includes TEST.") });
    expect((await yes(b.id)).ok).toBe(false);
    await withdraw(db, a.id, NOW);
    expect((await check(b.id)).ok).toBe(true);
  });

  it("counts a buy that hasn't finished, and only the shares that filled after", async () => {
    await addStock(db, "OTHR");
    await limit(1_600);
    const [a, b] = [await addPick(db), await addPick(db, { symbol: "OTHR" })];
    const order = await db.order.create({ data: { suggestionId: a.id, key: "k", symbol: "TEST", side: "buy", quantity: 4, limitCents: 2001, stopCents: 1801, targetCents: 2301, switchId: 0, status: "open", startedAt: NOW, cancelAfter: later(600_000) } });
    expect(await check(b.id)).toMatchObject({ rule: "theme" });
    await db.order.update({ where: { id: order.id }, data: { status: "cancelled", finishedAt: NOW, filledQty: 3 } });
    expect((await check(b.id)).ok).toBe(true);
  });

  it("refuses a pick with no theme until one is set, and a move only counts from the open", async () => {
    const pick = await addPick(db);
    await db.stockThemeChange.deleteMany();
    expect(await check(pick.id)).toMatchObject({ rule: "theme", detail: expect.stringContaining("TEST has no stock theme yet") });
    await setTheme(db, "TEST", "energy");
    await limit(800); // $80.00
    expect(await check(pick.id)).toMatchObject({ detail: expect.stringContaining("Energy would be 8.01%") });
    await setTheme(db, "TEST", "health", later(60_000));
    expect(await check(pick.id)).toMatchObject({ detail: expect.stringContaining("Energy would be") });
  });
});

describe("ending an approval", () => {
  let id: number;
  beforeEach(async () => { await setFirstPin(db, PIN, NOW); id = (await addPick(db)).id; });

  it("withdrawing works once, with no PIN, for good", async () => {
    await yes(id);
    expect(await withdraw(db, id, NOW)).toEqual({ ok: true, message: "Withdrawn." });
    expect(await liveApproval(db, id, NOW)).toBeNull();
    expect((await withdraw(db, id, NOW)).ok).toBe(false);
    expect((await yes(id)).message).toMatch(/already answered/);
  });

  it("the kill switch ends it, and turning the switch off doesn't bring it back, whatever the clock says", async () => {
    await yes(id);
    await turnOn(db, "you", later(-60_000)); // a clock that reads earlier than the approval
    expect(await liveApproval(db, id, NOW)).toBeNull();
    expect((await turnOff(db, PIN, NOW)).ok).toBe(true);
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(await liveApproval(db, id, NOW)).toBeNull();
    const [item] = await loadInbox(db, CEILINGS, NOW);
    expect([item.state, tabOf(item.state)]).toEqual(["stopped", "history"]);
  });

  it("works after the switch was used before", async () => {
    await turnOn(db, "you", NOW);
    await turnOff(db, PIN, NOW);
    await yes(id);
    expect(await liveApproval(db, id, NOW)).not.toBeNull();
  });

  it("nothing can be sent while the switch can't be read", async () => {
    await yes(id);
    const unreadable = new Proxy(db, { get: (t, k) => (k === "killSwitchChange" ? { findFirst: async () => { throw new Error("no such table"); } } : Reflect.get(t, k)) });
    expect(await openApprovals(unreadable, NOW)).toEqual([]);
  });

  it("rejecting keeps your note, trimmed, and never becomes an approval", async () => {
    expect((await reject(db, id, "  <b>not today</b>  ", NOW)).ok).toBe(true);
    expect(await db.approval.findFirst()).toMatchObject({ decision: "rejected", note: "<b>not today</b>", quantity: null });
    expect(await liveApproval(db, id, NOW)).toBeNull();
    expect((await withdraw(db, id, NOW)).ok).toBe(false);
  });

  it("an answered suggestion can't be deleted from under its record", async () => {
    await yes(id);
    await expect(db.suggestion.delete({ where: { id } })).rejects.toThrow();
  });
});

describe("the inbox", () => {
  it("puts each suggestion where it belongs", async () => {
    await setFirstPin(db, PIN, NOW);
    for (const s of ["AAA", "BBB", "CCC", "DDD"]) await addStock(db, s);
    const old = later(-3 * 86_400_000);
    const waiting = await addPick(db), blocked = await addPick(db, { symbol: "AAA", eligible: false }), practice = await addPick(db, { policy: "screen-only" });
    const approved = await addPick(db, { symbol: "BBB" }), rejected = await addPick(db, { symbol: "CCC" }), withdrawn = await addPick(db, { symbol: "DDD" });
    const expired = await addPick(db, { createdAt: old }), practised = await addPick(db, { policy: "screen-only" });
    await addPick(db, { source: "random" });
    await yes(withdrawn.id); await withdraw(db, withdrawn.id, NOW); await yes(approved.id); await reject(db, rejected.id, null, NOW); await answerPractice(db, practised.id, false, NOW);
    const states = new Map((await loadInbox(db, CEILINGS, NOW)).map((i) => [i.pick.id, i.state]));
    expect(Object.fromEntries([["waiting", waiting], ["blocked", blocked], ["practice", practice], ["approved", approved], ["rejected", rejected], ["withdrawn", withdrawn], ["expired", expired], ["practised", practised]]
      .map(([name, p]) => [name, states.get((p as typeof waiting).id)]))).toEqual({ waiting: "waiting", blocked: "blocked", practice: "practice", approved: "approved", rejected: "rejected", withdrawn: "withdrawn", expired: "expired", practised: "practised" });
    expect(states.size).toBe(8);
    expect((await loadWaiting(db, CEILINGS, NOW)).map((i) => i.pick.id).sort()).toEqual([waiting.id, practice.id].sort());
    const after = new Map((await loadInbox(db, CEILINGS, CLOSE)).map((i) => [i.pick.id, i.state]));
    expect([after.get(waiting.id), after.get(blocked.id), after.get(practice.id), after.get(approved.id)]).toEqual(["expired", "expired", "expired", "lapsed"]);
    expect(await loadWaiting(db, CEILINGS, CLOSE)).toEqual([]);
  });
});

describe("whatever the account and price", () => {
  it("nothing is approved that the checklist blocks, and what is approved keeps every limit", async () => {
    await setFirstPin(db, PIN, NOW);
    let approved = 0;
    const stoppedBy = new Set<string>();
    await fc.assert(fc.asyncProperty(
      // Near the limits, so a good share pass and the rest are stopped by different rules.
      fc.record({ equity: fc.integer({ min: 100, max: 5000 }), cash: fc.integer({ min: 20, max: 600 }), ask: fc.integer({ min: 1780, max: 2020 }), spread: fc.integer({ min: 0, max: 12 }), eligible: fc.integer({ min: 0, max: 9 }).map((n) => n > 0), max: fc.integer({ min: 1_000, max: 20_000 }) }),
      async ({ equity, cash, ask, spread, eligible, max }) => {
        await db.approval.deleteMany(); await db.agentRun.deleteMany();
        const { id } = await addPick(db, { eligible });
        await db.portfolioSnapshot.updateMany({ data: { accountValue: equity, buyingPower: cash } });
        await db.quote.updateMany({ data: { last: ask / 100, ask: ask / 100, bid: (ask - spread) / 100 } });
        const ceilings = { maxOrderCents: max, maxDailyOrderCents: 30_000 };
        const c = await check(id, NOW, ceilings);
        const shown = c.ok ? { quantity: c.order.quantity, limitCents: c.order.limitCents } : ORDER;
        expect((await yes(id, { shown, ceilings })).ok).toBe(c.ok);
        const live = await liveApproval(db, id, NOW);
        expect(live !== null).toBe(c.ok);
        if (!live) { if (!c.ok) stoppedBy.add(c.rule); return; }
        approved++;
        const value = live.quantity * live.limitCents;
        expect(eligible && live.limitCents === ask && value <= Math.min(max, 10_000) && value <= cash * 100 - 2000 && value <= equity * 25).toBe(true);
        expect(live.quantity * (live.limitCents - live.stopCents)).toBeLessThanOrEqual(equity);
      }), { numRuns: 60, seed: 7 });
    expect(approved).toBeGreaterThan(5);
    expect(stoppedBy.size).toBeGreaterThan(2);
  }, 30_000);
});
