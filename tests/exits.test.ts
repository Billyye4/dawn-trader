// The exit monitor: when Dawn sells, for how much, how it tries again, and
// everything that must stop it from selling twice or selling too much.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ownOrders, ownSales } from "@/lib/execution/activity";
import type { OrderBroker } from "@/lib/execution/broker";
import { entryCents, openEntries, symbolsToSell } from "@/lib/execution/entries";
import { exitLimitCents, NOT_HELD_WAIT_MS } from "@/lib/execution/exits";
import { orderPass } from "@/lib/execution/loop";
import { canSendOrders, makeOrderBroker } from "@/lib/execution/make-broker";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { settleNotSent } from "@/lib/execution/track";
import { haltEverything, readKillSwitch, turnOff, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, bought, holding, market, MINUTE, priced, SECOND, UUID } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, NOW, PIN, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await addStock(db, "TEST"); await addAccount(db); });

/** A market where Dawn holds `held` shares of TEST at this price. */
function at(last: number, behave: (o: { symbol: string }) => Behaviour = () => ({}), held = 4) {
  const m = market(behave);
  m.m.quote = priced(last);
  m.m.account.positions = held > 0 ? [holding(held)] : [];
  const next = async (ms = 30 * SECOND) => { m.m.pass(ms); return m.run(db); };
  return { ...m, next };
}
const sales = () => db.order.findMany({ where: { side: "sell" }, orderBy: { id: "asc" }, include: { events: { orderBy: { id: "asc" } } } });
const check = () => db.exitCheck.findFirst();
const sold = (m: ReturnType<typeof at>) => m.broker.book.filter((o) => o.side === "sell").reduce((n, o) => n + o.filledQuantity, 0);

describe("the price it asks for", () => {
  const collar = 100; // 1%
  it.each([
    ["just under the bid", "stop", 1895, 1894, 1892],
    ["a cent under a cheap stock's bid", "stop", 300, 299, 298],
    ["the collar's low end without a bid", "stop", 1895, 0, 1877],
    ["never under the collar when the bid is far away", "stop", 1895, 1500, 1877],
    ["never over the collar when the bid is far above", "stop", 1895, 2500, 1913],
    ["never under the target", "target", 2150, 2149, 2150],
    ["just under the bid when it's well past the target", "target", 2300, 2299, 2297],
    ["just under the bid on day 20, even just short of the target", "time", 2149, 2148, 2146],
    ["the collar's low end on day 20 without a bid", "time", 2080, 0, 2060],
  ] as const)("is %s", (_, reason, lastCents, bidCents, want) => {
    expect(exitLimitCents(reason, { lastCents, bidCents }, 2150, collar)).toBe(want);
  });
  it("always passes the collar the checklist uses", () => {
    for (let last = 1; last < 5000; last += 7) for (const bid of [0, last - 1, last, last + 1, last * 2]) {
      const limit = exitLimitCents("stop", { lastCents: last, bidCents: Math.max(0, bid) }, 1, collar);
      expect(limit).toBeGreaterThan(0);
      expect(Math.abs(limit - last) * 10_000).toBeLessThanOrEqual(collar * last);
    }
  });
});

it("sells whatever the stock themes say: over the limit, or with no theme at all", async () => {
  await db.riskLimitChange.create({ data: { requestedAt: NOW, effectiveAt: NOW, key: "maxThemeBps", oldValue: 5_000, newValue: 100, riskier: false } });
  await db.stockThemeChange.deleteMany();
  await bought(db);
  const m = at(18.95);
  await m.run(db);
  expect(m.broker.placeCalls).toBe(1);
});

describe("a stop or target", () => {
  it.each([
    ["a cent above the stop", 19.01, null], ["at the stop", 19, "stop"], ["below the stop", 18.95, "stop"], ["far past the stop, after a gap", 12, "stop"],
    ["a cent below the target", 21.49, null], ["at the target", 21.5, "target"], ["far past the target", 30, "target"],
  ] as const)("%s: %s", async (_, last, reason) => {
    await bought(db);
    const m = at(last);
    await m.run(db);
    expect((await sales()).map((s) => s.reason)).toEqual(reason ? [reason] : []);
    expect(m.broker.placeCalls).toBe(reason ? 1 : 0);
    expect(await check()).toMatchObject({ checkedAt: NOW, lastCents: Math.round(last * 100), rule: reason ? null : "crossed", dueSince: reason ? NOW : null });
  });

  it("sells everything Dawn bought, once, and says what it got", async () => {
    const entry = await bought(db);
    const m = at(18.95);
    await m.run(db);
    expect(await sales()).toMatchObject([{ entryId: entry.id, suggestionId: null, attempt: 1, quantity: 4, limitCents: 1892, stopCents: 1900, targetCents: 2150, status: "open", key: expect.stringMatching(UUID) }]);
    await m.next();
    expect(await sales()).toMatchObject([{ status: "filled", filledQty: 4, avgFillPrice: 18.94 }]);
    for (let i = 0; i < 10; i++) await m.next();
    expect(m.broker.placeCalls).toBe(1);
    expect(await openEntries(db)).toEqual([]);
    expect(await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } })).toMatchObject({ positions: [], cash: 575.76 });
    expect((await readKillSwitch(db)).on).toBe(false); // its own sale isn't an order it doesn't know
  });

  it("reads prices once a minute while nothing has to be sold, in one call for every stock", async () => {
    await bought(db); await bought(db, { symbol: "OTHER" });
    const m = at(20);
    let looks: string[][] = [];
    const counting = new Proxy(m.broker, { get: (t, k) => (k === "look" ? (s: string[]) => { looks.push(s); return t.look(s); } : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as (...a: never[]) => unknown).bind(t) : Reflect.get(t, k)) });
    for (const s of [0, 30, 59, 60, 90, 120]) { m.m.now = new Date(NOW.getTime() + s * SECOND); await m.run(db, counting); }
    expect(looks).toEqual([["TEST", "OTHER"], ["TEST", "OTHER"], ["TEST", "OTHER"]]);
    looks = [];
    await reset(db); await m.run(db, counting);
    expect(looks).toEqual([]); // nothing held, nothing read
  });

  it("asks for a stock's price once, however many times it was bought, and not at all when halted", async () => {
    await bought(db); await bought(db);
    const m = at(20);
    const looks: string[][] = [];
    const counting = new Proxy(m.broker, { get: (t, k) => (k === "look" ? (s: string[]) => { looks.push(s); return t.look(s); } : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as (...a: never[]) => unknown).bind(t) : Reflect.get(t, k)) });
    await m.run(db, counting);
    expect(looks).toEqual([["TEST"]]);
    await haltEverything(db, "you", NOW);
    m.m.pass(MINUTE); await m.run(db, counting);
    expect(looks).toHaveLength(1);
  });

  it.each(["look", "fresh"] as const)("an order Dawn didn't place, seen in the %s reading, turns the kill switch on, and doesn't stop a sale", async (reading) => {
    await bought(db);
    const m = at(reading === "look" ? 20 : 18.95); // at 20 there's only the look
    const stranger = { brokerId: "stranger", symbol: "OTHER", side: "buy", quantity: 1, state: "filled", createdAt: NOW, placedAgent: "agentic", agentInitiated: true, limitCents: 500, filledQuantity: 1, avgFillPrice: 5 };
    await m.run(db, proxy(m, reading, async (a) => reading === "look"
      ? { ...a, orders: [...(a.orders as object[]), stranger] }
      : { ...a, portfolio: { ...(a.portfolio as object), orders: [...(a.portfolio as { orders: object[] }).orders, stranger] } }));
    expect(await db.brokerOrder.findFirst({ where: { brokerId: "stranger" } })).toMatchObject({ placedByDawn: false });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order", exitsHalted: false });
    m.m.quote = priced(18.95); m.m.pass(MINUTE); await m.run(db);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("logs what it did, without the stock, a price, or a line for every pass it waits", async () => {
    const entry = await bought(db);
    const m = at(18.95, () => ({ fills: [0, 0, 0, 4] }));
    const lines = [await m.run(db), await m.next(10 * SECOND), await m.next(10 * SECOND), await m.next(10 * SECOND)];
    const [sale] = await sales();
    expect(lines[1]).toEqual([]); // open, and waited for
    expect(lines.flat()).toEqual([`sale for order ${entry.id}: sent`, `order ${sale.id}: filled`]);
  });

  it("sells stops before targets, whichever was bought first", async () => {
    await bought(db, { symbol: "UP" }); await bought(db, { symbol: "DOWN" });
    const m = at(20);
    m.m.quotes = { UP: priced(22), DOWN: priced(18) };
    m.m.account.positions = [holding(4, "UP"), holding(4, "DOWN")];
    await m.run(db);
    expect((await sales()).map((s) => s.symbol)).toEqual(["DOWN", "UP"]);
  });

  it("only during regular hours, on trading days", async () => {
    await bought(db);
    const m = at(18);
    for (const closed of ["2027-01-05T14:29:59Z", "2027-01-05T21:00:00Z", "2027-01-09T17:00:00Z", "2027-01-01T17:00:00Z", "2027-11-26T18:00:00Z"]) { // before, after, Saturday, New Year's Day, a 1 PM close
      m.m.now = new Date(closed); await m.run(db);
      expect(m.broker.placeCalls, closed).toBe(0);
    }
    m.m.now = new Date("2027-01-05T14:30:00Z"); await m.run(db);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("not when the checked price has recovered, and then it's no longer due", async () => {
    await bought(db);
    const m = at(18.95);
    let first = true;
    const broker = new Proxy(m.broker, { get: (t, k) => (k === "fresh" && first ? async (s: string) => { first = false; m.m.quote = priced(19.4); return t.fresh(s); } : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as (...a: never[]) => unknown).bind(t) : Reflect.get(t, k)) });
    await m.run(db, broker);
    expect(await sales()).toEqual([]);
    expect(await check()).toMatchObject({ rule: "crossed", dueSince: null, lastCents: 1940 });
  });
});

describe("day 20", () => {
  // Bought Tue 2027-01-05. Day 20 is Tue 2027-02-02, and the sale starts at 3:45 PM ET.
  const BOUGHT = new Date("2027-01-05T17:30:00Z");
  const DUE = new Date("2027-02-02T20:45:00Z");
  const NEXT_OPEN = new Date("2027-02-03T14:30:00Z");
  const after = (ms: number, from = DUE) => new Date(from.getTime() + ms);
  /** Between its levels, at this moment. */
  async function held(now: Date, last = 20.8, behave?: () => Behaviour) {
    await bought(db, { startedAt: BOUGHT });
    const m = at(last, behave);
    m.m.now = now;
    return m;
  }

  it("sells what reached neither level, once, 15 minutes before the close", async () => {
    const m = await held(after(-SECOND));
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "crossed", dueSince: null });
    await m.next(MINUTE);
    expect(await sales()).toMatchObject([{ reason: "time", quantity: 4, limitCents: 2077, stopCents: 1900, targetCents: 2150, status: "open" }]);
    for (let i = 0; i < 10; i++) await m.next();
    expect(await sales()).toMatchObject([{ status: "filled", filledQty: 4 }]);
    expect(m.broker.placeCalls).toBe(1);
    expect(await openEntries(db)).toEqual([]);
  });

  it.each([["the stop", 18.95, "stop"], ["the target", 21.5, "target"]] as const)("%s still comes first", async (_, last, reason) => {
    const m = await held(DUE, last);
    await m.run(db);
    expect((await sales()).map((s) => s.reason)).toEqual([reason]);
  });

  it("missed, because the PC was asleep: sells at the next open, not before", async () => {
    const m = await held(after(16 * MINUTE)); // 4:01 PM
    await m.run(db);
    m.m.now = after(-SECOND, NEXT_OPEN); await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    m.m.now = NEXT_OPEN; await m.run(db);
    expect((await sales()).map((s) => s.reason)).toEqual(["time"]);
  });

  it("one that doesn't fill is priced again, and carries on the next day", async () => {
    const m = await held(after(13 * MINUTE), 20.8, () => ({ fills: [0] })); // 3:58 PM
    await m.run(db);
    m.m.quote = priced(20.5); await m.next(MINUTE); await m.next();
    expect((await sales()).map((s) => [s.attempt, s.limitCents])).toEqual([[1, 2077], [2, 2047]]);
    await m.next(3 * MINUTE); // closed: cancelled, and nothing new is sent
    await m.next(MINUTE);
    expect((await sales()).map((s) => s.status)).toEqual(["cancelled", "cancelled"]);
    expect(await check()).toMatchObject({ dueSince: after(13 * MINUTE) });
    m.m.behave = () => ({}); m.m.now = NEXT_OPEN; await m.run(db); await m.next();
    expect((await sales()).at(-1)).toMatchObject({ attempt: 3, reason: "time", status: "filled", filledQty: 4 });
    expect(sold(m)).toBe(4);
  });

  it("a stop reached between two tries takes over", async () => {
    const m = await held(DUE, 20.8, () => ({ accept: "no" }));
    await m.run(db);
    m.m.quote = priced(18.9); m.m.behave = () => ({}); await m.next(10 * MINUTE);
    expect((await sales()).map((s) => s.reason)).toEqual(["time", "stop"]);
  });

  it("counts from the day of the buy, even if Dawn only learned the next day that it filled", async () => {
    await bought(db, { startedAt: BOUGHT, finishedAt: new Date("2027-01-06T14:31:00Z") });
    const m = at(20.8); m.m.now = DUE;
    await m.run(db);
    expect((await sales()).map((s) => s.reason)).toEqual(["time"]);
  });

  it("each buy has its own 20 days", async () => {
    const m = await held(DUE);
    const later = await bought(db, { startedAt: new Date("2027-01-06T17:30:00Z") });
    m.m.account.positions = [holding(8)];
    for (let i = 0; i < 20; i++) await m.next();
    expect((await openEntries(db)).map((e) => e.entry.id)).toEqual([later.id]);
    m.m.now = new Date("2027-02-03T20:45:00Z"); await m.run(db); await m.next();
    expect(await openEntries(db)).toEqual([]);
    expect(sold(m)).toBe(8);
  });

  it("waits for the next trading day when more of the stock was bought that day, by anyone", async () => {
    const m = await held(DUE);
    const today = after(-60 * MINUTE);
    await db.brokerOrder.create({ data: { brokerId: "yours", symbol: "TEST", side: "buy", quantity: 1, state: "filled", createdAt: today, firstSeenAt: today, lastSeenAt: today, acknowledgedAt: today } });
    await m.run(db);
    expect(await sales()).toEqual([]);
    expect(await check()).toMatchObject({ rule: "sameDay", dueSince: null, detail: expect.stringContaining("day 20 sale waits") });
    m.m.now = NEXT_OPEN; await m.run(db);
    expect((await sales()).map((s) => s.reason)).toEqual(["time"]);
  });

  it("sells only the shares Dawn bought", async () => {
    const m = await held(DUE);
    m.m.account.positions = [holding(10), holding(5, "YOURS")];
    for (let i = 0; i < 6; i++) await m.next();
    expect((await sales()).map((s) => [s.symbol, s.quantity])).toEqual([["TEST", 4]]);
  });

  it("the kill switch doesn't stop it, \"Halt everything\" does", async () => {
    const m = await held(DUE);
    await haltEverything(db, "you", DUE); await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    await db.killSwitchChange.create({ data: { at: DUE, on: false, source: "you" } });
    await turnOn(db, "you", DUE); await m.next();
    expect(m.broker.placeCalls).toBe(1);
  });

  it("goes after stops and before targets", async () => {
    for (const symbol of ["UP", "OLD", "DOWN"]) await bought(db, { symbol, startedAt: BOUGHT });
    const m = at(20); m.m.now = DUE;
    m.m.quotes = { UP: priced(22), OLD: priced(20.8), DOWN: priced(18) };
    m.m.account.positions = ["UP", "OLD", "DOWN"].map((s) => holding(4, s));
    await m.run(db);
    expect((await sales()).map((s) => [s.symbol, s.reason])).toEqual([["DOWN", "stop"], ["OLD", "time"], ["UP", "target"]]);
  });

  it("starts at 12:45 PM when the market closes at 1 PM", async () => {
    await bought(db, { startedAt: new Date("2027-10-29T17:30:00Z") }); // day 20 is Fri 2027-11-26
    const m = at(20.8);
    m.m.now = new Date("2027-11-26T17:44:59Z"); await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    await m.next(MINUTE);
    expect((await sales()).map((s) => s.reason)).toEqual(["time"]);
  });
});

describe("the day it was bought", () => {
  const today = new Date("2027-01-05T15:00:00Z");
  it.each([
    ["a normal dip waits", 18.9, false], ["a target waits", 22, false], ["a cent short of severe waits", 18.01, false], ["a severe loss sells", 18, true],
  ] as const)("%s", async (_, last, sells) => {
    await bought(db, { startedAt: today });
    const m = at(last);
    await m.run(db);
    expect(await sales()).toHaveLength(sells ? 1 : 0);
    if (!sells) expect(await check()).toMatchObject({ rule: "sameDay", dueSince: null, checkedAt: NOW, detail: expect.stringContaining("bought today") });
  });

  it("a severe loss that recovers before it's sold is no longer due", async () => {
    await bought(db, { startedAt: today });
    const m = at(18, () => ({ accept: "no" }));
    await m.run(db);
    expect(await check()).toMatchObject({ dueSince: NOW });
    m.m.quote = priced(18.5); await m.next();
    expect(await check()).toMatchObject({ rule: "sameDay", dueSince: null });
  });

  it("a buy that filled right at its stop isn't sold for the next small move", async () => {
    await bought(db, { startedAt: today, avgFillPrice: 19 });
    const m = at(18.95);
    await m.run(db);
    expect(await sales()).toEqual([]);
    m.m.quote = priced(18); await m.next(MINUTE); // twice the distance you approved
    expect(await sales()).toHaveLength(1);
  });

  it("the next trading day, the normal stop sells", async () => {
    await bought(db, { startedAt: today });
    const m = at(18.9);
    await m.run(db);
    m.m.now = new Date("2027-01-06T14:30:00Z"); await m.run(db);
    expect(await sales()).toMatchObject([{ reason: "stop" }]);
  });

  it("an older position waits too when more of the stock was bought today, by anyone", async () => {
    await bought(db);
    await db.brokerOrder.create({ data: { brokerId: "yours", symbol: "TEST", side: "buy", quantity: 1, state: "filled", createdAt: today, firstSeenAt: today, lastSeenAt: today, acknowledgedAt: today } });
    const m = at(18.9);
    await m.run(db);
    expect(await sales()).toEqual([]);
    expect((await check())?.rule).toBe("sameDay");
  });
});

describe("a sale that doesn't fill", () => {
  it("is cancelled after a minute, and sent again only once that's confirmed, at the new price", async () => {
    await bought(db);
    let cancel: Behaviour["cancel"] = "ignored";
    const m = at(18.95, () => ({ fills: [0], get cancel() { return cancel; } }));
    await m.run(db);
    await m.next();
    expect((await sales())[0].cancelReason).toBeNull(); // 30 seconds in
    m.m.quote = priced(18.5);
    await m.next();
    expect(m.broker.cancelCalls).toBe(1);
    expect(await sales()).toMatchObject([{ status: "open", cancelReason: "It didn't fill in time." }]); // asked, not confirmed: no second sale
    cancel = "works";
    await m.next();
    expect(await sales()).toMatchObject([{ status: "cancelled", filledQty: 0 }, { status: "open", attempt: 2, quantity: 4, limitCents: 1847 }]);
    expect((await sales())[0].events.at(-1)?.detail).toBe("Cancelled. Nothing was sold.");
  });

  it("sells only the shares that are left after part of it filled", async () => {
    await bought(db);
    const m = at(18.95);
    m.m.behave = () => (m.broker.book.length === 0 ? { fills: [1] } : {});
    await m.run(db); await m.next(); await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ status: "cancelled", filledQty: 1 }, { status: "filled", quantity: 3, filledQty: 3 }]);
    expect(sold(m)).toBe(4);
  });

  it("keeps a fill that arrives while it's cancelling, and doesn't sell again", async () => {
    await bought(db);
    const m = at(18.95, () => ({ fills: [0, 0, 4] }));
    await m.run(db); await m.next(); await m.next(MINUTE); await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ status: "filled", filledQty: 4 }]);
  });

  it("keeps the rest when the price is back above the stop, with the same stop", async () => {
    await bought(db);
    const m = at(18.95, () => ({ fills: [1] }));
    await m.run(db); await m.next(); m.m.quote = priced(20); await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ status: "cancelled", filledQty: 1 }]);
    expect(await openEntries(db)).toMatchObject([{ remaining: 3, entry: { stopCents: 1900 }, check: { dueSince: null } }]);
  });

  it("isn't asked for every few seconds when the broker keeps refusing", async () => {
    await bought(db);
    const m = at(18.95, () => ({ accept: "no" }));
    await m.run(db);
    await m.next(); expect(m.broker.placeCalls).toBe(1);
    expect(await check()).toMatchObject({ rule: "refused", dueSince: NOW });
    await m.next(); expect(m.broker.placeCalls).toBe(2);
    for (let i = 0; i < 60; i++) await m.next();
    expect(m.broker.placeCalls).toBeLessThanOrEqual(11); // each minute 5 times, then every 5 minutes
    expect((await sales()).every((s) => s.status === "rejected")).toBe(true);
  });
});

describe("what it never sells", () => {
  it("shares Dawn didn't buy", async () => {
    const m = at(1, undefined, 50);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    await bought(db); await m.run(db);
    expect(await sales()).toMatchObject([{ quantity: 4 }]); // of the 54
  });

  it("more than the account holds, or part of a share", async () => {
    await bought(db);
    const m = at(18.95, undefined, 2.9);
    await m.run(db);
    expect(await sales()).toMatchObject([{ quantity: 2 }]);
  });

  it("shares the account doesn't show, and it only asks again every 5 minutes", async () => {
    await bought(db);
    const m = at(18.95, undefined, 0);
    let [fresh, looks] = [0, 0];
    const counting = new Proxy(m.broker, { get: (t, k) => (k === "fresh" ? (s: string) => { fresh++; return t.fresh(s); } : k === "look" ? (s: string[]) => { looks++; return t.look(s); } : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as (...a: never[]) => unknown).bind(t) : Reflect.get(t, k)) });
    await m.run(db, counting);
    expect(await check()).toMatchObject({ rule: "held", dueSince: NOW });
    for (let s = 30; s * SECOND < NOT_HELD_WAIT_MS; s += 30) { m.m.pass(30 * SECOND); await m.run(db, counting); }
    expect(fresh).toBe(1);
    expect(looks).toBe(5); // prices still once a minute
    m.m.account.positions = [holding(4)];
    m.m.pass(MINUTE); await m.run(db, counting);
    expect(await sales()).toHaveLength(1);
  });

  it("more than a part-filled buy bought", async () => {
    await bought(db, { filledQty: 2, status: "cancelled" });
    const m = at(18.95, undefined, 10); // the other 8 aren't Dawn's
    await m.run(db); await m.next();
    expect(await sales()).toMatchObject([{ quantity: 2, status: "filled" }]);
  });

  it("anything of a buy that never filled", async () => {
    await bought(db, { filledQty: 0, status: "cancelled" });
    const m = at(18.95);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
  });

  it("two buys of one stock at the same time: the second waits for the first", async () => {
    await bought(db); await bought(db, { quantity: 3, stopCents: 1950 });
    const m = at(18.95, undefined, 7);
    await m.run(db);
    expect(await sales()).toMatchObject([{ quantity: 4 }]);
    await m.next(); await m.next();
    expect((await sales()).map((s) => [s.quantity, s.status])).toEqual([[4, "filled"], [3, "filled"]]);
    expect(sold(m)).toBe(7);
  });
});

describe("a price or account it can't use", () => {
  it.each([
    ["an old price", (m: ReturnType<typeof at>) => proxy(m, "look", async (l: object) => ({ ...l, quotes: [{ ...priced(18), symbol: "TEST", ts: new Date(m.m.now.getTime() - 16 * SECOND) }] })), "quote"],
    ["no price", (m: ReturnType<typeof at>) => proxy(m, "look", async (l: object) => ({ ...l, quotes: [] })), "quote"],
    ["no answer", (m: ReturnType<typeof at>) => proxy(m, "look", async () => { throw new Error("down"); }), "broker"],
    ["nonsense", (m: ReturnType<typeof at>) => proxy(m, "look", async () => ({ quotes: "?" })), "broker"],
    ["no account", (m: ReturnType<typeof at>) => proxy(m, "fresh", async () => { throw new Error("down"); }), "broker"],
    ["another stock's price", (m: ReturnType<typeof at>) => proxy(m, "fresh", async (f) => ({ ...f, quote: { ...(f as { quote: object }).quote, symbol: "OTHER" } })), "broker"],
    ["an old account reading", (m: ReturnType<typeof at>) => proxy(m, "fresh", async (f) => ({ ...f, portfolio: { ...(f as { portfolio: object }).portfolio, ts: new Date(m.m.now.getTime() - 61 * SECOND) } })), "stale"],
    ["a stock that can't be traded now", (m: ReturnType<typeof at>) => proxy(m, "fresh", async (f) => ({ ...f, tradable: false })), "session"],
    ["a preview that fails", (m: ReturnType<typeof at>) => proxy(m, "preview", async () => { throw new Error("down"); }), "broker"],
  ] as const)("%s sells nothing, says why, and tries again", async (_, broken, rule) => {
    await bought(db);
    const m = at(18.95);
    await m.run(db, broken(m));
    expect(await sales()).toEqual([]);
    expect(await check()).toMatchObject({ rule, detail: expect.any(String) });
    if (rule === "quote") expect((await check())?.checkedAt).toBeNull();
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(await db.riskEvent.findMany()).toMatchObject([{ rule, suggestionId: null }]);
    await m.next(MINUTE);
    expect(await sales()).toHaveLength(1);
  });

  it("an unreadable price doesn't count as checked, and isn't logged again the same day", async () => {
    await bought(db);
    const m = at(20);
    await m.run(db);
    for (let i = 1; i <= 3; i++) { m.m.pass(MINUTE); await m.run(db, proxy(m, "look", async () => { throw new Error("down"); })); }
    expect(await check()).toMatchObject({ checkedAt: NOW, rule: "broker" });
    expect(await db.riskEvent.count()).toBe(1);
  });

  it("a missing bid still sells, at the lowest price the collar allows", async () => {
    await bought(db);
    const m = at(18.95);
    m.m.quote = { last: 18.95, bid: null, ask: null, previousClose: null };
    await m.run(db);
    expect(await sales()).toMatchObject([{ limitCents: 1877 }]);
  });

  it("too slow a check sells nothing", async () => {
    await bought(db);
    const m = at(18.95);
    await m.run(db, proxy(m, "preview", async (p) => { m.m.pass(61 * SECOND); return p; }));
    expect(await sales()).toEqual([]);
    expect((await check())?.rule).toBe("slow");
  });

  it.each(["symbol", "side", "type", "quantity", "limitCents"] as const)("a preview with another %s sells nothing and stops Dawn", async (field) => {
    await bought(db);
    const m = at(18.95, () => ({ preview: { [field]: field === "quantity" || field === "limitCents" ? 1 : "buy" } }));
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem", exitsHalted: false });
    expect(await db.riskEvent.findMany()).toMatchObject([{ rule: "preview" }]);
    m.m.behave = () => ({});
    await m.next(); // the switch being on doesn't stop the sale
    expect(await sales()).toHaveLength(1);
  });
});

type Any = Record<string, unknown>;
/** The same broker with one answer changed. */
function proxy(m: ReturnType<typeof at>, method: keyof OrderBroker, change: (answer: Any) => Promise<unknown>): OrderBroker {
  return new Proxy(m.broker, { get: (t, k) => {
    const value = Reflect.get(t, k);
    if (typeof value !== "function") return value;
    return k === method ? async (...a: unknown[]) => change(await (value as (...x: unknown[]) => Promise<Any>).apply(t, a)) : value.bind(t);
  } });
}

describe("no clear answer", () => {
  it("finds the sale in the account and never sends another", async () => {
    await bought(db);
    const m = at(18.95, () => ({ answer: "lost" }));
    await m.run(db);
    expect(await sales()).toMatchObject([{ status: "unknown" }]);
    await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ status: "filled" }]);
    expect(m.broker.placeCalls).toBe(1);
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("one that can't be found stops Dawn and waits for you; after your PIN it sells again", async () => {
    await setFirstPin(db, PIN, NOW);
    const entry = await bought(db);
    const m = at(18.95, () => ({ accept: "no", answer: "lost" }));
    await m.run(db);
    for (let i = 0; i < 20; i++) await m.next();
    expect(m.broker.placeCalls).toBe(1);
    const [lost] = await sales();
    expect(lost).toMatchObject({ status: "unknown", problem: "Dawn can't find this order in the account." });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem" });
    expect(await db.exitCheck.findUnique({ where: { entryId: entry.id } })).toMatchObject({ rule: "duplicate", dueSince: NOW });
    expect(await settleNotSent(db, lost.id, "000000", m.m.now)).toMatchObject({ ok: false });
    expect(await settleNotSent(db, lost.id, PIN, m.m.now)).toMatchObject({ ok: true, message: expect.stringContaining("stop and target again") });
    m.m.behave = () => ({});
    await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ status: "not-sent" }, { status: "filled", attempt: 2 }]);
    expect(sold(m)).toBe(4);
  });

  it("a sale below its limit is kept, but stops Dawn", async () => {
    await bought(db);
    const m = at(18.95);
    await m.run(db);
    m.broker.book[0].avgFillPrice = 18.91;
    await m.next();
    expect(await sales()).toMatchObject([{ status: "filled", filledQty: 4, problem: "The sale filled below its price limit." }]);
    expect((await readKillSwitch(db)).on).toBe(true);
  });
});

describe("two order processes at once", () => {
  it("send one sale between them, however often they meet", async () => {
    for (let round = 0; round < 5; round++) {
      await reset(db); await addStock(db, "TEST"); await addAccount(db); await bought(db);
      const m = at(18.95, () => ({ fills: [0, 2] }));
      const again = () => orderPass(db, m.broker, m.options, new Map(), { at: null });
      for (let i = 0; i < 8; i++) {
        await Promise.all([again(), again(), again()]);
        expect(m.broker.book.filter((o) => o.side === "sell" && ["queued", "partially_filled"].includes(o.state)).length).toBeLessThanOrEqual(1);
        m.m.pass(30 * SECOND);
      }
      expect(sold(m)).toBe(4);
      expect((await sales()).reduce((n, s) => n + s.filledQty, 0)).toBe(4);
    }
  });

  // Two buys of 4, but the account has only 4 shares left. While this process checks
  // the first buy's sale, the other process sells for the second.
  it.each([
    ["is open", { status: "open", filledQty: 0 }], ["has already filled", { status: "filled", filledQty: 4, finishedAt: NOW }],
  ])("a sale checked while the other's %s isn't sent", async (_, other) => {
    await bought(db);
    const second = await bought(db);
    const m = at(18.95);
    let previews = 0;
    await m.run(db, proxy(m, "preview", async (p) => {
      if (previews++ === 0) {
        await db.order.create({ data: { entryId: second.id, attempt: 1, reason: "stop", key: "other", symbol: "TEST", side: "sell", quantity: 4, limitCents: 1892, stopCents: 1900, targetCents: 2150, switchId: 0, startedAt: NOW, cancelAfter: NOW, ...other } });
        m.m.account.positions = [];
      }
      return p;
    }));
    expect(previews).toBe(1);
    expect(m.broker.placeCalls).toBe(0);
    expect(await sales()).toHaveLength(1); // the other's
  });

  it("nor is one for more shares than Dawn still has at that moment", async () => {
    const entry = await bought(db);
    const m = at(18.95);
    await m.run(db, proxy(m, "preview", async (p) => { await db.order.update({ where: { id: entry.id }, data: { filledQty: 3 } }); return p; }));
    expect(m.broker.placeCalls).toBe(0);
  });
});

describe("the kill switch", () => {
  it("doesn't stop a sale, nor cancel one that's open", async () => {
    await bought(db);
    await turnOn(db, "you", NOW);
    const m = at(18.95, () => ({ fills: [0, 4] }));
    await m.run(db);
    await m.next(10 * SECOND);
    expect(await sales()).toMatchObject([{ status: "open", cancelReason: null }]);
    await m.next(10 * SECOND);
    expect(await sales()).toMatchObject([{ status: "filled", cancelReason: null }]);
    expect((await readKillSwitch(db)).on).toBe(true);
  });

  it("\"Halt everything\" stops selling, cancels an open sale, and needs the PIN to end", async () => {
    await setFirstPin(db, PIN, NOW);
    await bought(db);
    const m = at(18.95, () => ({ fills: [0] }));
    await m.run(db);
    expect(await haltEverything(db, "you", m.m.now)).toBe(true);
    await m.next();
    expect(await sales()).toMatchObject([{ status: "cancelled", cancelReason: "You halted everything." }]);
    for (let i = 0; i < 5; i++) await m.next(MINUTE);
    expect(m.broker.placeCalls).toBe(1);
    expect(await turnOff(db, "000000", m.m.now)).toMatchObject({ ok: false });
    await m.next(); expect(m.broker.placeCalls).toBe(1);
    expect(await turnOff(db, PIN, m.m.now)).toMatchObject({ ok: true });
    await m.next(); expect(m.broker.placeCalls).toBe(2);
  });

  it("halting at the last moment, right before the sale is written down, sends nothing", async () => {
    await bought(db);
    const m = at(18.95);
    await m.run(db, proxy(m, "preview", async (p) => { await haltEverything(db, "you", m.m.now); return p; }));
    expect(await sales()).toEqual([]);
    expect(m.broker.placeCalls).toBe(0);
  });
});

describe("buys of the same stock", () => {
  it("an open buy is cancelled and confirmed before the older shares are sold", async () => {
    await bought(db);
    const { id } = await addPick(db);
    await approveFast(db, id);
    await db.approval.updateMany({ data: { stopCents: 1000 } }); // its own stop isn't reached
    await db.order.create({ data: { suggestionId: id, key: "open", symbol: "TEST", side: "buy", quantity: 4, limitCents: 2001, stopCents: 1000, targetCents: 2301, switchId: 0, status: "open", brokerId: "b-open", startedAt: NOW, cancelAfter: new Date(NOW.getTime() + 10 * MINUTE) } });
    const m = at(17, () => ({}));
    m.broker.book.push({ key: "open", behaviour: { fills: [0] }, looks: 0, brokerId: "b-open", symbol: "TEST", side: "buy", quantity: 4, limitCents: 2001, stopCents: null, state: "queued", createdAt: NOW, placedAgent: "agentic", agentInitiated: true, filledQuantity: 0, avgFillPrice: null });
    await db.brokerOrder.create({ data: { brokerId: "b-open", symbol: "TEST", side: "buy", quantity: 4, state: "queued", createdAt: NOW, firstSeenAt: NOW, lastSeenAt: NOW, placedByDawn: true } });
    await m.run(db);
    expect(await sales()).toEqual([]);
    expect(await check()).toMatchObject({ rule: "duplicate" });
    await m.next();
    expect(await db.order.findFirst({ where: { key: "open" } })).toMatchObject({ status: "cancelled", cancelReason: "Dawn is selling this stock." });
    expect(await sales()).toHaveLength(1);
  });

  it("an approved buy isn't sent while Dawn is selling the stock, or after it sold it today", async () => {
    await bought(db);
    await approveFast(db, (await addPick(db)).id);
    const m = at(18.95, () => ({ fills: [0, 4] }));
    await m.run(db); await m.next(10 * SECOND); await m.next(10 * SECOND);
    m.m.quote = priced(20);
    for (let i = 0; i < 4; i++) await m.next(MINUTE);
    expect(m.broker.book.map((o) => o.side)).toEqual(["sell"]);
    expect((await db.riskEvent.findMany({ where: { suggestionId: { not: null } } })).map((r) => r.rule)).toEqual(["openOrder", "dayTrades"]);
  });
});

describe("what sales mean for the next buy", () => {
  const sale = (entryId: number, over: object = {}) => db.order.create({ data: {
    entryId, attempt: 1, reason: "stop", key: `s-${entryId}`, symbol: "TEST", side: "sell", quantity: 4, limitCents: 1892, stopCents: 1900, targetCents: 2150, switchId: 0,
    status: "filled", filledQty: 4, avgFillPrice: 18.94, startedAt: NOW, cancelAfter: NOW, finishedAt: NOW, ...over,
  } });
  const dayStart = new Date("2027-01-05T05:00:00Z");
  const after = (ms: number) => ownSales(db, new Date(NOW.getTime() + ms), dayStart);

  it("a loss counts for 24 hours, and as a wash sale for 30 days", async () => {
    await sale((await bought(db)).id);
    expect(await after(0)).toEqual({ lost24hCents: 424, soldAtLoss30d: ["TEST"], soldSince: ["TEST"] });
    const DAY = 24 * 60 * MINUTE;
    expect((await after(DAY - 1)).lost24hCents).toBe(424);
    expect(await after(DAY)).toMatchObject({ lost24hCents: 0, soldAtLoss30d: ["TEST"] });
    expect((await after(30 * DAY)).soldAtLoss30d).toEqual([]);
  });

  it("a gain isn't a loss and doesn't hide one", async () => {
    await sale((await bought(db)).id);
    await sale((await bought(db, { symbol: "WIN" })).id, { symbol: "WIN", avgFillPrice: 30 });
    expect(await after(0)).toEqual({ lost24hCents: 424, soldAtLoss30d: ["TEST"], soldSince: ["TEST", "WIN"] });
  });

  it("only the filled shares count, and without a price the worst one does", async () => {
    await sale((await bought(db)).id, { status: "cancelled", filledQty: 1, avgFillPrice: null });
    expect((await after(0)).lost24hCents).toBe(2000 - 1892);
    expect(entryCents({ avgFillPrice: null, limitCents: 2001 })).toBe(2001);
  });

  it("a sale never uses up the limits on buying, but an unfinished one blocks its stock", async () => {
    const entry = await bought(db);
    await sale(entry.id, { status: "open", filledQty: 0, finishedAt: null });
    expect(await ownOrders(db, NOW, NOW, dayStart)).toEqual({ last24h: 0, last10m: 0, value24hCents: 0, uncounted: [], unfinished: ["TEST"], boughtSince: [] });
  });

  it("a stock that should be sold blocks a new buy even before its sale goes out", async () => {
    const entry = await bought(db);
    await db.exitCheck.create({ data: { entryId: entry.id, dueSince: NOW, updatedAt: NOW } });
    expect(await symbolsToSell(db)).toEqual(["TEST"]);
    expect((await ownOrders(db, NOW, NOW, dayStart)).unfinished).toEqual(["TEST"]);
    await sale(entry.id);
    expect(await symbolsToSell(db)).toEqual([]); // sold: nothing left
  });

  it("losses past the daily limit stop the next buy", async () => {
    await sale((await bought(db, { symbol: "LOSER" })).id, { symbol: "LOSER", avgFillPrice: 12 }); // $32 of $1,000, over 3%
    await approveFast(db, (await addPick(db)).id);
    const m = market();
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    expect(await db.riskEvent.findFirst()).toMatchObject({ rule: "dailyLimits" });
  });
});

it("a real database has no broker, so nothing is watched or sold", async () => {
  const real = { DATABASE_URL: "file:C:/somewhere/dawn.db" };
  expect(canSendOrders(real)).toBe(false);
  expect(makeOrderBroker(db, real)).toBeNull();
});
