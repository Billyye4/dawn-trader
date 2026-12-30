// Sending an approved order: what stops it, and that it's never sent twice. A
// real test database, a pretend broker and made-up accounts.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { liveApproval, reject, withdraw } from "@/lib/approvals/store";
import type { OrderBroker } from "@/lib/execution/broker";
import { sendApproved } from "@/lib/execution/send";
import { settleNotSent } from "@/lib/execution/track";
import { ingestPortfolio } from "@/lib/ingest/ingest";
import { readKillSwitch, turnOff, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, approveIt, market, MINUTE, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, NOW, PIN, racing, reset, setTheme } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
let id: number;
beforeEach(async () => {
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db); await setFirstPin(db, PIN, NOW);
  id = (await addPick(db)).id;
});
const later = (ms: number) => new Date(NOW.getTime() + ms);
const only = () => db.order.findFirstOrThrow({ include: { events: { orderBy: { id: "asc" } } } });
const lastReason = async () => (await db.riskEvent.findFirst({ orderBy: { id: "desc" } }))?.rule;

describe("an approved order", () => {
  it("is sent exactly as approved, recorded as Dawn's, and filled", async () => {
    const m = market();
    await approveIt(db, id);
    expect(await m.run(db)).toEqual([`approved order for suggestion ${id}: sent`]);
    expect(m.broker.book).toMatchObject([{ symbol: "TEST", side: "buy", quantity: 4, limitCents: 2001 }]);
    const o = await only();
    expect(o).toMatchObject({ status: "open", quantity: 4, limitCents: 2001, stopCents: 1801, targetCents: 2301, brokerId: m.broker.book[0].brokerId, startedAt: NOW, cancelAfter: later(10 * MINUTE) });
    expect(await db.brokerOrder.findMany()).toMatchObject([{ placedByDawn: true, brokerId: o.brokerId }]);
    expect((await readKillSwitch(db)).on).toBe(false);

    m.m.pass(30 * SECOND);
    await m.run(db);
    const done = await only();
    expect(done).toMatchObject({ status: "filled", filledQty: 4, avgFillPrice: 20.01, finishedAt: later(30 * SECOND), problem: null });
    expect(done.events.map((e) => e.status)).toEqual(["sending", "open", "filled"]);
    // The account is saved again, so Positions shows the shares.
    expect(await db.position.findMany({ where: { snapshot: { ts: later(30 * SECOND) } } })).toMatchObject([{ symbol: "TEST", quantity: 4, avgCost: 20.01 }]);
  });

  it("can't be sent again, answered again or withdrawn once it's finished", async () => {
    const m = market();
    await approveIt(db, id);
    for (let i = 0; i < 4; i++) { await m.run(db); m.m.pass(MINUTE); }
    expect(m.broker.placeCalls).toBe(1);
    expect(await liveApproval(db, id, NOW)).toBeNull();
    expect((await withdraw(db, id, NOW)).ok).toBe(false);
    expect((await reject(db, id, null, NOW)).ok).toBe(false);
    expect((await approveIt(db, id)).ok).toBe(false);
  });

  it("isn't sent when its stock theme filled up after you approved it, and is once there's room", async () => {
    const m = market();
    await approveIt(db, id);
    await setTheme(db, "HELDX", "other");
    m.m.account.positions = [{ symbol: "HELDX", quantity: 1, avgCost: 400, marketValue: 419.97 }];
    await m.run(db);
    expect(await lastReason()).toBe("theme");
    expect(await db.order.count()).toBe(0);
    m.m.account.positions[0].marketValue = 419.96;
    m.m.pass(5 * MINUTE);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("isn't sent outside regular hours, on a holiday or after an early close", async () => {
    const m = market();
    await approveIt(db, id);
    for (const at of ["2027-01-05T14:29:59Z", "2027-01-05T21:00:00Z", "2027-01-09T17:00:00Z", "2027-01-01T17:00:00Z", "2026-12-24T18:00:00Z"]) {
      m.m.now = new Date(at);
      expect(await m.run(db)).toEqual([]);
    }
    expect(m.broker.placeCalls).toBe(0);
  });

  it("nothing else is ever sent: unanswered, rejected, research and withdrawn picks, or an approval that ran out", async () => {
    const m = market();
    await addPick(db, { policy: "screen-only" });
    await addPick(db);
    const [no, back] = [await addPick(db), await addPick(db)];
    await reject(db, no.id, null, NOW);
    await approveIt(db, back.id); await withdraw(db, back.id, NOW);
    expect(await m.run(db)).toEqual([]);
    await approveIt(db, id);
    await db.approval.update({ where: { suggestionId: id }, data: { expiresAt: NOW } });
    expect(await m.run(db)).toEqual([]);
    expect([m.broker.placeCalls, await db.order.count()]).toEqual([0, 0]);
  });
});

describe("checked again just before it's sent", () => {
  const set = <T extends object>(target: T, over: Partial<T>) => Object.assign(target, over);
  const cases: [string, string, (m: ReturnType<typeof market>["m"], o: ReturnType<typeof market>["options"]) => unknown][] = [
    ["ceilings aren't set", "ceilings", (_m, o) => { o.ceilings = null; }],
    ["the stock left the watchlist", "allowlist", () => db.symbol.update({ where: { symbol: "TEST" }, data: { onWatchlist: false } })],
    ["its screen no longer passes", "eligible", () => db.screenResult.updateMany({ data: { eligible: false } })],
    ["it reports earnings this week", "earnings", () => db.earningsEvent.create({ data: { symbol: "TEST", reportDate: "2027-01-07", fetchedAt: NOW } as never })],
    ["there's no bid", "quote", (m) => set(m.quote, { bid: null })],
    ["the spread is wide", "quote", (m) => set(m.quote, { bid: 19 })],
    ["the price is at the stop", "levels", (m) => set(m.quote, { last: 18.01, bid: 18, ask: 18.02 })],
    ["the account shrank, so fewer shares fit", "size", (m) => set(m.account, { accountValue: 700 })],
    ["there isn't enough cash", "orderValue", (m) => set(m.account, { buyingPower: 80 })],
    ["too many stocks are held", "symbolsHeld", (m) => set(m.account, { positions: ["AAA", "BBB", "CCC"].map((symbol) => ({ symbol, quantity: 1, avgCost: 1, marketValue: 1 })) })],
    ["too much of it is held", "concentration", (m) => set(m.account, { positions: [{ symbol: "TEST", quantity: 20, avgCost: 20, marketValue: 400 }] })],
    ["the price moved away from the limit", "collar", (m) => set(m.quote, { last: 22, bid: 21.99, ask: 22.01 })],
    ["the trade approvals setting wasn't read", "tradeApprovals", (m) => set(m.account, { tradeApprovals: undefined })],
  ];
  it.each(cases)("nothing is sent when %s (%s)", async (_name, rule, change) => {
    const m = market();
    await approveIt(db, id);
    await change(m.m, m.options);
    await m.run(db);
    expect([m.broker.placeCalls, await db.order.count(), await lastReason()]).toEqual([0, 0, rule]);
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("a bigger account doesn't change the order", async () => {
    const m = market();
    await approveIt(db, id);
    set(m.m.account, { accountValue: 50_000, buyingPower: 50_000 });
    await m.run(db);
    expect(m.broker.book).toMatchObject([{ quantity: 4 }]);
  });

  const answering = (broker: OrderBroker, over: Partial<OrderBroker>): OrderBroker =>
    new Proxy(broker, { get: (t, k) => (k in over ? over[k as keyof OrderBroker] : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as () => unknown).bind(t) : Reflect.get(t, k)) });

  it.each<[string, string, (m: ReturnType<typeof market>) => Partial<OrderBroker>]>([
    ["can't be read", "broker", () => ({ fresh: async () => { throw new Error("down"); } })],
    ["answers with nonsense", "broker", () => ({ fresh: async () => ({ ok: true }) as never })],
    ["prices another stock", "broker", (m) => ({ fresh: async (s) => { const f = await m.broker.fresh(s); return { ...f, quote: { ...f.quote, symbol: "OTHR" } }; } })],
    ["gives an account reading from yesterday", "stale", (m) => ({ fresh: async (s) => { const f = await m.broker.fresh(s); return { ...f, portfolio: { ...f.portfolio, ts: later(-25 * 60 * MINUTE) } }; } })],
    ["gives an old price", "quote", (m) => ({ fresh: async (s) => { const f = await m.broker.fresh(s); return { ...f, quote: { ...f.quote, ts: later(-16 * SECOND) } }; } })],
    ["says the stock can't be traded", "session", (m) => ({ fresh: async (s) => ({ ...(await m.broker.fresh(s)), tradable: false }) })],
    ["can't preview", "broker", () => ({ preview: async () => { throw new Error("down"); } })],
    ["takes over a minute", "slow", (m) => ({ preview: async (o) => { m.m.pass(MINUTE + 1); return m.broker.preview(o); } })],
  ])("nothing is sent when the broker %s", async (_name, rule, over) => {
    const m = market();
    await approveIt(db, id);
    await m.run(db, answering(m.broker, over(m)));
    expect([m.broker.placeCalls, await db.order.count(), await lastReason()]).toEqual([0, 0, rule]);
  });

  it.each([["symbol", "OTHR"], ["side", "sell"], ["type", "market"], ["quantity", 5], ["limitCents", 2002], ["quantity", "four"]])("a preview with %s %j stops Dawn", async (field, value) => {
    const m = market(() => ({ preview: { [field]: value } }));
    await approveIt(db, id);
    expect(await m.run(db)).toEqual([`approved order for suggestion ${id}: stopped (preview)`]);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem" });
    expect([m.broker.placeCalls, await db.order.count(), await lastReason()]).toEqual([0, 0, "preview"]);
    m.m.pass(10 * MINUTE);
    expect(await m.run(db)).toEqual([]);
  });

  it.each([["a research pick", { policy: "screen-only" }], ["a baseline's pick", { source: "random" }]])("%s isn't sent, even with an approval saved some other way", async (_name, over) => {
    const m = market();
    await approveFast(db, (await addPick(db, over)).id);
    await m.run(db);
    expect([m.broker.placeCalls, await db.order.count()]).toEqual([0, 0]);
  });

  it("a second order for the same stock waits until the first has finished", async () => {
    const m = market(() => ({ fills: [0] }));
    await approveFast(db, id);
    await m.run(db);
    await approveFast(db, (await addPick(db)).id);
    await m.run(db);
    expect([m.broker.placeCalls, await lastReason()]).toEqual([1, "openOrder"]);
  });

  it("tries again, saves each reason once, and sends when it can", async () => {
    const m = market();
    await approveIt(db, id);
    m.m.quote.bid = null;
    for (let i = 0; i < 12; i++) { await m.run(db); m.m.pass(30 * SECOND); } // 6 minutes
    expect(await db.riskEvent.count()).toBe(1);
    expect(m.m.tries.get(id)?.count).toBe(6); // once a minute
    m.m.quote.bid = 19.99;
    for (let i = 0; i < 10; i++) { await m.run(db); m.m.pass(30 * SECOND); }
    expect(m.broker.placeCalls).toBe(1);
  });
});

describe("ended just before it's written down", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["withdrawn", () => withdraw(db, id, NOW)],
    ["ended by the kill switch", () => turnOn(db, "you", NOW)],
    ["ended by the kill switch turning on and off again", async () => { await turnOn(db, "you", NOW); await turnOff(db, PIN, NOW); }],
    ["expired", () => db.approval.update({ where: { suggestionId: id }, data: { expiresAt: NOW } })],
    ["changed", () => db.approval.update({ where: { suggestionId: id }, data: { quantity: 5 } })],
  ])("an approval %s isn't sent, and leaves no order", async (_name, end) => {
    const m = market();
    await approveIt(db, id);
    await sendApproved(racing(db, end), m.broker, m.options, m.m.tries);
    expect([m.broker.placeCalls, await db.order.count(), await db.orderEvent.count()]).toEqual([0, 0, 0]);
  });

  it("two workers at once send it once", async () => {
    const m = market();
    await approveIt(db, id);
    await Promise.all([1, 2, 3].map(() => sendApproved(db, m.broker, m.options, new Map())));
    expect([m.broker.placeCalls, await db.order.count()]).toEqual([1, 1]);
  });

  it("another worker that got there first wins", async () => {
    const m = market();
    await approveIt(db, id);
    const out = await sendApproved(racing(db, () => sendApproved(db, m.broker, m.options, new Map())), m.broker, m.options, new Map());
    expect(out).toEqual([{ suggestionId: id, outcome: "gone" }]);
    expect(m.broker.placeCalls).toBe(1);
  });
});

describe("no clear answer", () => {
  it.each(["lost", "garbled"] as const)("a %s answer to an order that went through is found, not sent again", async (answer) => {
    const m = market(() => ({ answer, fills: [0, 4] }));
    await approveIt(db, id);
    await m.run(db);
    expect(await only()).toMatchObject({ status: "unknown", brokerId: null });
    m.m.pass(30 * SECOND);
    await m.run(db);
    expect(await only()).toMatchObject({ status: "open", brokerId: m.broker.book[0].brokerId });
    m.m.pass(30 * SECOND);
    await m.run(db);
    expect(await only()).toMatchObject({ status: "filled", problem: null });
    expect(m.broker.placeCalls).toBe(1);
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(await db.brokerOrder.findMany()).toMatchObject([{ placedByDawn: true }]);
  });

  it("one that never arrived stops Dawn after 3 looks and 2 minutes, and only your answer clears it", async () => {
    const m = market(() => ({ accept: "no", answer: "lost" }));
    await approveIt(db, id);
    await m.run(db);
    for (let i = 0; i < 3; i++) { m.m.pass(30 * SECOND); await m.run(db); }
    expect((await readKillSwitch(db)).on).toBe(false); // 3 looks, but only 90 seconds
    const { id: order } = await only();
    expect((await settleNotSent(db, order, PIN, m.m.now)).message).toMatch(/still looking/);
    m.m.pass(30 * SECOND); await m.run(db);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem" });
    expect((await only()).problem).toMatch(/can't find/);

    expect((await turnOff(db, PIN, m.m.now)).message).toMatch(/Answer that on Positions/);
    expect(await settleNotSent(db, order, "111111", m.m.now)).toMatchObject({ ok: false });
    expect(await settleNotSent(db, order + 1, PIN, m.m.now)).toMatchObject({ ok: false });
    expect(await settleNotSent(db, order, PIN, m.m.now)).toMatchObject({ ok: true });
    expect(await settleNotSent(db, order, PIN, m.m.now)).toMatchObject({ ok: false });
    expect(await only()).toMatchObject({ status: "not-sent" });
    expect(await turnOff(db, PIN, m.m.now)).toMatchObject({ ok: true });
    m.m.pass(10 * MINUTE); await m.run(db);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("two looks aren't enough, however long it's been", async () => {
    const m = market(() => ({ accept: "no", answer: "lost" }));
    await approveIt(db, id);
    await m.run(db);
    for (let i = 0; i < 2; i++) { m.m.pass(5 * MINUTE); await m.run(db); }
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("an order that turns up after you said it wasn't there stops everything", async () => {
    const m = market(() => ({ accept: "no", answer: "lost" }));
    await approveIt(db, id);
    for (let i = 0; i < 6; i++) { await m.run(db); m.m.pass(30 * SECOND); }
    await settleNotSent(db, (await only()).id, PIN, m.m.now);
    await turnOff(db, PIN, m.m.now);
    m.broker.foreign.push({ brokerId: "late", symbol: "TEST", side: "buy", quantity: 4, state: "filled", createdAt: NOW, placedAgent: "x", agentInitiated: true, limitCents: 2001, stopCents: null, filledQuantity: 4, avgFillPrice: 20 });
    await ingestPortfolio(db, { now: m.m.now, provider: { name: "t", getDailyBars: async () => [], getQuotes: async () => [], getPortfolio: async () => (await m.broker.fresh("TEST")).portfolio } });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order" });
  });

  it("counts against the limits while it's unknown", async () => {
    const m = market(() => ({ accept: "no", answer: "lost" }));
    await approveIt(db, id);
    await addStock(db, "OTHR");
    const other = await addPick(db, { symbol: "OTHR" });
    await m.run(db);
    m.m.account.buyingPower = 170; // room for one $80 order above the $20 reserve, not for two
    await db.portfolioSnapshot.updateMany({ data: { buyingPower: 170 } });
    expect((await approveIt(db, other.id)).message).toMatch(/above the cash reserve/);
    await db.order.updateMany({ data: { status: "not-sent", finishedAt: NOW } });
    expect(await approveIt(db, other.id)).toMatchObject({ ok: true });
  });

  it("a clear refusal is final", async () => {
    const m = market(() => ({ accept: "no" }));
    await approveIt(db, id);
    for (let i = 0; i < 5; i++) { await m.run(db); m.m.pass(MINUTE); }
    expect(await only()).toMatchObject({ status: "rejected", filledQty: 0 });
    expect(m.broker.placeCalls).toBe(1);
  });
});

describe("matching an order in the account", () => {
  const seen = (over: object = {}) => ({ brokerId: "b-1", symbol: "TEST", side: "buy" as const, quantity: 4, state: "queued", createdAt: NOW, placedAgent: "agentic", agentInitiated: true, limitCents: 2001 as number | null, stopCents: null, filledQuantity: 0, avgFillPrice: null, ...over });
  const lose = async () => {
    const m = market(() => ({ accept: "no", answer: "lost" }));
    await approveIt(db, id);
    await m.run(db);
    m.m.pass(30 * SECOND);
    return m;
  };
  it.each([["another stock", { symbol: "OTHR" }], ["a sale", { side: "sell" }], ["another size", { quantity: 5 }], ["a dollar amount", { quantity: null }], ["another price", { limitCents: 1999 }], ["one from before", { createdAt: later(-2 * MINUTE) }], ["one you placed yourself", { agentInitiated: false }]])("%s isn't it, and stops Dawn", async (_name, over) => {
    const m = await lose();
    m.broker.foreign.push(seen(over));
    await m.run(db);
    expect(await only()).toMatchObject({ status: "unknown", brokerId: null });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order" });
  });
  it("an order without a readable price can still be it", async () => {
    const m = await lose();
    m.broker.foreign.push(seen({ limitCents: null }));
    await m.run(db);
    expect(await only()).toMatchObject({ status: "open", brokerId: "b-1" });
  });
  it("an order Dawn already knew about isn't it, so the new one is", async () => {
    const m = await lose();
    await db.brokerOrder.create({ data: { brokerId: "b-0", symbol: "TEST", side: "buy", quantity: 4, state: "filled", createdAt: NOW, firstSeenAt: NOW, lastSeenAt: NOW, acknowledgedAt: NOW } });
    m.broker.foreign.push(seen({ brokerId: "b-0" }), seen());
    await m.run(db);
    expect(await only()).toMatchObject({ status: "open", brokerId: "b-1" });
    expect(await db.brokerOrder.findUnique({ where: { brokerId: "b-0" } })).toMatchObject({ placedByDawn: false });
  });
  it("one a refresh already recorded as a stranger's becomes Dawn's once the broker says so", async () => {
    const m = market(() => ({ fills: [0] }));
    await approveIt(db, id);
    const place = m.broker.place.bind(m.broker);
    m.broker.place = async (o) => {
      const answer = await place(o);
      await db.brokerOrder.create({ data: { brokerId: m.broker.book[0].brokerId, symbol: "TEST", side: "buy", quantity: null, state: "new", createdAt: NOW, firstSeenAt: NOW, lastSeenAt: NOW } });
      return answer;
    };
    await m.run(db);
    expect(await db.brokerOrder.findMany()).toMatchObject([{ placedByDawn: true }]);
  });
  it("with two that could be it, links neither and stops", async () => {
    const m = await lose();
    m.broker.foreign.push(seen(), seen({ brokerId: "b-2" }));
    await m.run(db);
    expect(await only()).toMatchObject({ status: "unknown", brokerId: null });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order" });
  });
  it("an answer that names a different order from the one found stops Dawn", async () => {
    const m = market(() => ({ fills: [0] }));
    await approveIt(db, id);
    const broker: OrderBroker = new Proxy(m.broker, { get: (t, k) => k !== "place" ? (typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as () => unknown).bind(t) : Reflect.get(t, k)) : async (o: never) => {
      await t.place(o);
      await ingestPortfolio(db, { now: NOW, provider: { name: "t", getDailyBars: async () => [], getQuotes: async () => [], getPortfolio: async () => (await t.fresh("TEST")).portfolio } });
      return { kind: "accepted", brokerId: "another" };
    } });
    expect(await m.run(db, broker)).toEqual([`approved order for suggestion ${id}: stopped (link)`]);
    expect(await readKillSwitch(db)).toMatchObject({ on: true });
    expect((await only()).problem).toMatch(/different order/);
  });
  it("a refresh that sees the order before the answer comes raises no alarm", async () => {
    const m = market(() => ({ fills: [0] }));
    await approveIt(db, id);
    const broker: OrderBroker = new Proxy(m.broker, { get: (t, k) => k !== "place" ? (typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as () => unknown).bind(t) : Reflect.get(t, k)) : async (o: never) => {
      const answer = await t.place(o);
      await ingestPortfolio(db, { now: NOW, provider: { name: "t", getDailyBars: async () => [], getQuotes: async () => [], getPortfolio: async () => (await t.fresh("TEST")).portfolio } });
      return answer;
    } });
    expect(await m.run(db, broker)).toEqual([`approved order for suggestion ${id}: sent`]);
    expect(await only()).toMatchObject({ status: "open", brokerId: m.broker.book[0].brokerId });
    expect((await readKillSwitch(db)).on).toBe(false);
  });
});
