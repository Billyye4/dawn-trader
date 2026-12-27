// Dawn's whole order code on top of its Robinhood code: what goes out, what
// happens after a call that was proven never made, how a lost order is found by
// its own id, and what waits when Robinhood wants your approval or has a warning.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dueAlerts } from "@/lib/alerts/collect";
import { exitStatus, orderStatus } from "@/lib/execution/describe";
import { openEntries } from "@/lib/execution/entries";
import { couldBe } from "@/lib/execution/link";
import type { OrderBroker, OrderReading } from "@/lib/execution/broker";
import { ingestPortfolio } from "@/lib/ingest/ingest";
import { readKillSwitch } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, bought, holding, MINUTE, SECOND, UUID } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, CEILINGS, NOW, PIN, reset } from "./helpers/picks";
import { ACCOUNT, throughRobinhood, type Relay, type Sent } from "./helpers/robinhood";
import { answering, isOpen, offers, stopMarket } from "./helpers/stops";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await addStock(db, "TEST"); await addAccount(db); await setFirstPin(db, PIN, NOW); });

const PLACE = "place_equity_order";
const sells = () => db.order.findMany({ where: { side: "sell" }, orderBy: { id: "asc" } });
const check = () => db.exitCheck.findFirstOrThrow();
const on = async () => (await readKillSwitch(db)).on;

/** The usual market, seen through Robinhood's code. `relay` can be changed as the test goes. */
function robinhood({ held = 4, relay = () => "makes" as Relay }: { held?: number; relay?: (s: Sent) => Relay } = {}) {
  const m = stopMarket(db, 20, { held });
  const r = { relay };
  const { broker, sent } = throughRobinhood(m.broker, () => m.m.now, (s) => r.relay(s));
  const next = async (ms = 30 * SECOND, using: OrderBroker = broker) => { m.m.pass(ms); return m.run(db, using); };
  return { ...m, r, robin: broker, sent, next, run: () => m.run(db, broker), placed: () => sent.filter((s) => s.tool === PLACE) };
}
const placing = (how: Relay, times = Infinity) => { let n = 0; return (s: Sent): Relay => (s.tool === PLACE && n++ < times ? how : "makes"); };

describe("one buy, from approval to its sale", () => {
  it("sends each order once, exactly, with its own id", async () => {
    const m = robinhood({ held: 0 });
    await approveFast(db, (await addPick(db)).id);
    for (let i = 0; i < 4; i++) await m.next();
    m.at(23.5);
    for (let i = 0; i < 6; i++) await m.next();
    expect(m.placed()).toHaveLength(2); // bought today, so the target waits a day
    m.m.now = new Date("2027-01-06T15:00:00Z");
    for (let i = 0; i < 8; i++) await m.next();

    const orders = await db.order.findMany({ orderBy: { id: "asc" } });
    expect(orders.map((o) => [o.side, o.type, o.status, o.filledQty])).toEqual([["buy", "limit", "filled", 4], ["sell", "stop", "cancelled", 0], ["sell", "limit", "filled", 4]]);
    const [buy, stop, sale] = orders;
    const common = { account_number: ACCOUNT, symbol: "TEST", quantity: "4", market_hours: "regular_hours" };
    const inputs = [
      { ...common, side: "buy", type: "limit", limit_price: "20.01", time_in_force: "gfd" },
      { ...common, side: "sell", type: "stop_market", stop_price: (stop.limitCents / 100).toFixed(2), time_in_force: "gtc" },
      { ...common, side: "sell", type: "limit", limit_price: (sale.limitCents / 100).toFixed(2), time_in_force: "gfd" },
    ];
    expect(m.sent).toEqual([
      { tool: "review_equity_order", input: inputs[0] }, { tool: PLACE, input: { ...inputs[0], ref_id: buy.key } },
      { tool: "review_equity_order", input: inputs[1] }, { tool: PLACE, input: { ...inputs[1], ref_id: stop.key } },
      { tool: "cancel_equity_order", input: { account_number: ACCOUNT, order_id: stop.brokerId } },
      { tool: "review_equity_order", input: inputs[2] }, { tool: PLACE, input: { ...inputs[2], ref_id: sale.key } },
    ]);
    expect(new Set([buy.key, stop.key, sale.key]).size).toBe(3);
    for (const o of [buy, stop, sale]) expect(o.key).toMatch(UUID);
    expect(await on()).toBe(false);
  });
});

describe("a call that was proven never made", () => {
  it("ends a buy: its approval is used up, and you're told", async () => {
    const m = robinhood({ held: 0, relay: placing("skips") });
    const { id } = await addPick(db);
    await approveFast(db, id);
    expect(await m.run()).toEqual([`approved order for suggestion ${id}: not-sent`]);
    for (let i = 0; i < 20; i++) await m.next(MINUTE);
    expect(m.placed()).toHaveLength(1);
    expect(m.broker.book).toEqual([]);
    const o = await db.order.findFirstOrThrow({ include: { events: true } });
    expect(o).toMatchObject({ status: "not-sent", looks: 0, brokerId: null, problem: null, finishedAt: NOW });
    expect(o.events.map((e) => e.detail)).toEqual(["Passed every check. Sending.", "The request never left for the broker, so nothing was sent."]);
    expect(orderStatus(o, NOW)).toBe("Never reached the broker");
    expect(await on()).toBe(false);
    expect((await dueAlerts(db, m.m.now, CEILINGS)).map((a) => a.kind)).toContain("order-update");
  });

  it("gives a stop a new try with a new id, less and less often", { timeout: 30_000 }, async () => {
    await bought(db);
    const m = robinhood({ relay: placing("skips") });
    const at: number[] = [];
    for (let s = 0; s < 40 * 60; s += 30) {
      const before = m.placed().length;
      await (s === 0 ? m.run() : m.next());
      if (m.placed().length > before) at.push(Math.round((m.m.now.getTime() - NOW.getTime()) / MINUTE));
    }
    // Every minute at first, then every 5.
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(gaps.slice(0, 4).every((g) => g >= 1 && g <= 2)).toBe(true);
    expect(gaps.slice(5).every((g) => g >= 5 && g <= 6)).toBe(true);
    expect(at.length).toBeGreaterThan(8);
    expect(new Set(m.placed().map((s) => s.input.ref_id)).size).toBe(at.length);
    expect((await check()).detail).toMatch(/^No stop is held for this stock\. The last stop never reached the broker\. Dawn checks the price every minute/);
    expect(await on()).toBe(false);

    m.r.relay = () => "makes";
    for (let i = 0; i < 14; i++) await m.next();
    expect(offers(m)).toHaveLength(1);
    expect((await openEntries(db))[0].stop).toMatchObject({ status: "open", attempt: at.length + 1 });
    expect(await db.brokerOrder.count({ where: { placedByDawn: false } })).toBe(0);
  });

  it("gives a sale a new try with a new id, after a wait", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    m.r.relay = placing("skips", 2);
    m.at(21.6);
    const tries: number[] = [];
    for (let s = 0; s < 6 * 60; s += 15) {
      const before = m.placed().length;
      await m.next(15 * SECOND);
      if (m.placed().length > before) tries.push(s);
      if (tries.length === 1 && s === tries[0] + 15) expect((await check())).toMatchObject({ rule: "refused", detail: "The sale never reached the broker. Dawn tries again in a few minutes." });
    }
    expect(tries).toHaveLength(3);
    expect(tries[1] - tries[0]).toBeGreaterThanOrEqual(60);
    expect((await sells()).filter((o) => o.type !== "stop").map((o) => [o.attempt, o.status, o.filledQty])).toEqual([[1, "not-sent", 0], [2, "not-sent", 0], [3, "filled", 4]]);
    expect(await on()).toBe(false);
  });

  it("a sale the broker refused says so instead", async () => {
    await bought(db);
    const m = robinhood();
    m.at(18.5);
    m.m.behave = () => ({ accept: "no" });
    await m.run();
    await m.next(15 * SECOND);
    expect(await check()).toMatchObject({ rule: "refused", detail: "The broker refused the sale. Dawn tries again in a few minutes." });
  });

  it("isn't mixed up with your own answer that an order isn't there", async () => {
    // You answered for this one, so the next sale doesn't wait.
    const entry = await bought(db);
    const m = robinhood();
    m.m.quote = { ...m.m.quote, last: 21.6, bid: 21.59, ask: 21.61 };
    await db.order.create({ data: { entryId: entry.id, attempt: 1, reason: "target", key: "k", symbol: "TEST", side: "sell", quantity: 4, limitCents: 2150, stopCents: 1900, targetCents: 2150, switchId: 0, status: "not-sent", looks: 3, startedAt: NOW, cancelAfter: NOW, finishedAt: NOW } });
    await m.run();
    expect(m.placed()).toHaveLength(1);
  });
});

describe("an order without an answer", () => {
  it.each([["a buy", 0], ["a stop", 4]])("%s that did go out is found by its id, and never sent again", async (_, held) => {
    if (held) await bought(db); else await approveFast(db, (await addPick(db)).id);
    const m = robinhood({ held, relay: placing("loses", 1) });
    await m.run();
    const [lost] = await db.order.findMany({ orderBy: { id: "desc" }, take: 1 });
    expect(lost).toMatchObject({ status: "unknown", brokerId: null });
    await m.next();
    expect(await db.order.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({ brokerId: m.broker.book[0].brokerId, problem: null });
    expect(m.placed().filter((s) => s.input.ref_id === lost.key)).toHaveLength(1);
    expect(await on()).toBe(false);
  });

  const twin = (over: Partial<OrderReading> = {}): OrderReading => ({ brokerId: "twin", symbol: "TEST", side: "sell", quantity: 4, state: "queued", createdAt: new Date(NOW.getTime() + SECOND), placedAgent: "agentic", agentInitiated: true, limitCents: null, stopCents: 1900, filledQuantity: 0, avgFillPrice: null, ...over });
  /** A stop whose call got stuck, and these other orders in the account. */
  async function stuck(...others: OrderReading[]) {
    await bought(db);
    const m = robinhood({ relay: placing("sticks") });
    await m.run();
    m.broker.foreign.push(...others);
    await m.next();
    const [stop] = await sells();
    return { m, stop };
  }
  it("another order with the same shares and price, but its own id, isn't Dawn's", async () => {
    const { m, stop } = await stuck(twin({ refId: "22222222-2222-4222-8222-222222222222" }));
    expect(stop).toMatchObject({ status: "unknown", brokerId: null });
    expect(await db.brokerOrder.findMany()).toMatchObject([{ brokerId: "twin", placedByDawn: false }]);
    expect(await on()).toBe(true);
    expect(m.placed()).toHaveLength(1);
  });
  it("without any id, shares and price decide, as before", async () => {
    const { stop } = await stuck(twin());
    expect(stop).toMatchObject({ status: "open", brokerId: "twin" });
    expect(await on()).toBe(false);
  });
  it("without any id, another kind of order at that price isn't it", async () => {
    const m = await stuck();
    expect(couldBe(m.stop, { ...twin(), type: "stop" })).toBe(true);
    for (const type of ["limit", "other"]) expect(couldBe(m.stop, { ...twin(), type })).toBe(false);
    expect(couldBe(m.stop, { ...twin(), type: null })).toBe(true);
  });
  it("two that could be it are never guessed between", async () => {
    const { stop } = await stuck(twin(), twin({ brokerId: "twin-2" }));
    expect(stop).toMatchObject({ status: "unknown", brokerId: null });
    expect(await on()).toBe(true);
  });
  it("its id settles it even among twins", async () => {
    await bought(db);
    const m = robinhood({ relay: placing("sticks") });
    await m.run();
    const { key } = (await sells())[0];
    m.broker.foreign.push(twin({ brokerId: "mine", refId: key.toUpperCase() }));
    await m.next();
    expect((await sells())[0]).toMatchObject({ status: "open", brokerId: "mine" });
    expect(await on()).toBe(false);
  });
  it("its id on an order that isn't what Dawn sent stops everything", async () => {
    await bought(db);
    const m = robinhood({ relay: placing("sticks") });
    await m.run();
    m.broker.foreign.push(twin({ brokerId: "odd", refId: (await sells())[0].key, stopCents: 1500 }));
    for (let i = 0; i < 3; i++) await m.next(MINUTE);
    expect((await sells())[0]).toMatchObject({ brokerId: "odd", problem: "The order in the account isn't the one Dawn sent." });
    expect(await on()).toBe(true);
    expect(m.placed()).toHaveLength(1);
  });
  it("a price refresh finds it by its id too, though it reads no prices", async () => {
    await bought(db);
    const m = robinhood({ relay: placing("sticks") });
    await m.run();
    const [{ key }] = await sells();
    const seen = (brokerId: string, refId: string) => ({ brokerId, refId, symbol: "TEST", side: "sell" as const, quantity: 4, state: "queued", createdAt: NOW, placedAgent: null, agentInitiated: null });
    const refresh = (orders: ReturnType<typeof seen>[]) => ingestPortfolio(db, { now: NOW, provider: { name: "t", getDailyBars: async () => [], getQuotes: async () => [], drainCost: () => 0, getPortfolio: async () => ({ ts: NOW, accountValue: 1, cash: 1, buyingPower: 1, positions: [holding(4)], orders, tradeApprovals: false }) } });
    await refresh([seen("b", key)]);
    expect((await sells())[0]).toMatchObject({ status: "open", brokerId: "b" });
    expect(couldBe((await sells())[0], seen("c", "33333333-3333-4333-8333-333333333333"))).toBe(false);
  });
});

describe("a stop that would end at the close", () => {
  const lasting = (m: ReturnType<typeof robinhood>, untilCancelled: boolean | null) => answering(m.robin, "look", (l: { orders: OrderReading[] }) => ({ ...l, orders: l.orders.map((o) => ({ ...o, untilCancelled })) }));
  it("stops everything and says so", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    for (let i = 0; i < 3; i++) await m.next(MINUTE, lasting(m, false));
    expect((await sells())[0].problem).toMatch(/end this stop at the close/);
    expect(await on()).toBe(true);
    expect((await dueAlerts(db, m.m.now, CEILINGS)).map((a) => a.kind)).toContain("order-problem");
  });
  it("is only assumed when the account says so", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    for (let i = 0; i < 3; i++) await m.next(MINUTE, lasting(m, null));
    expect((await sells())[0]).toMatchObject({ problem: null, status: "open" });
    expect(await on()).toBe(false);
  });
  it("doesn't matter for a buy, which should end then", async () => {
    await approveFast(db, (await addPick(db)).id);
    const m = robinhood({ held: 0 });
    for (let i = 0; i < 3; i++) await m.next();
    expect(await db.order.findFirstOrThrow()).toMatchObject({ status: "filled", problem: null });
  });
  it("a new stop is looked at once within a minute, then every 15", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    expect((await sells())[0].lastLookAt).toBeNull();
    await m.next(MINUTE);
    const first = (await sells())[0].lastLookAt;
    expect(first).toEqual(m.m.now);
    for (let i = 0; i < 13; i++) await m.next(MINUTE);
    expect((await sells())[0].lastLookAt).toEqual(first);
    await m.next(2 * MINUTE);
    expect((await sells())[0].lastLookAt).toEqual(m.m.now);
  });
});

describe("Robinhood wants your approval, or has a warning", () => {
  const hold = { rule: "warning" as const, detail: "Robinhood has a warning about this order (MADE_UP), so Dawn didn't send it." };
  /** Holds up every preview that matches. */
  const holding_ = (m: ReturnType<typeof robinhood>, when: (p: { side: string; type: string }) => boolean) => answering(m.robin, "preview", (p: { side: string; type: string }) => (when(p) ? { ...p, hold } : p));

  it("a buy waits, says why once, and goes out when it's gone", async () => {
    const { id } = await addPick(db);
    await approveFast(db, id);
    const m = robinhood({ held: 0 });
    for (let i = 0; i < 3; i++) await m.next(MINUTE, holding_(m, () => true));
    expect(m.placed()).toEqual([]);
    expect(await db.order.count()).toBe(0);
    expect(await db.riskEvent.findMany()).toMatchObject([{ suggestionId: id, rule: "warning", detail: hold.detail }]);
    expect(await on()).toBe(false);
    await m.next(MINUTE);
    expect(m.placed()).toHaveLength(1);
  });

  it("a preview of a different order stops everything, warning or not", async () => {
    await approveFast(db, (await addPick(db)).id);
    const m = robinhood({ held: 0 });
    await m.next(MINUTE, answering(m.robin, "preview", (p: object) => ({ ...p, quantity: 40, hold })));
    expect(await on()).toBe(true);
    expect(m.placed()).toEqual([]);
  });

  it("a stop waits 5 minutes between tries, and Positions says nothing is held", async () => {
    await bought(db);
    const m = robinhood();
    const using = holding_(m, (p) => p.type === "stop");
    for (let i = 0; i < 10; i++) await m.next(MINUTE, using);
    expect(m.placed()).toEqual([]);
    expect(m.sent.filter((s) => s.tool === "review_equity_order")).toHaveLength(2);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining(hold.detail) });
    await m.next(5 * MINUTE);
    expect(offers(m)).toHaveLength(1);
  });

  it("a sale at the target puts its stop back, and asks again after 15 minutes", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    m.at(21.6);
    const using = holding_(m, (p) => p.type === "limit");
    const asked = () => m.sent.filter((s) => s.tool === "review_equity_order" && s.input.type === "limit").length;
    for (let i = 0; i < 14; i++) await m.next(MINUTE, using);
    expect(asked()).toBe(1);
    expect(offers(m)).toMatchObject([{ stopCents: 1900 }]);
    expect(await check()).toMatchObject({ rule: "warning", detail: hold.detail });
    expect((await dueAlerts(db, m.m.now, CEILINGS)).map((a) => a.kind)).toContain("exit-problem");
    const [open] = await openEntries(db);
    expect(exitStatus(open, m.m.now, { canSell: true, halted: false, marketOpen: true })).toEqual({ warn: true, text: `Should be sold. ${hold.detail} A stop at $19.00 is held at the broker, so it works even while Dawn is off.` });
    for (let i = 0; i < 4; i++) await m.next(MINUTE, using);
    expect(asked()).toBe(2);
    for (let i = 0; i < 20; i++) await m.next(MINUTE);
    expect((await sells()).at(-1)).toMatchObject({ reason: "target", status: "filled", filledQty: 4 });
    expect(m.broker.book.filter(isOpen)).toEqual([]);
  });

  it("if the stop can't go back at once, that's tried again a minute later, not after 15", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    m.at(21.6);
    const using = holding_(m, (p) => p.type === "limit");
    m.r.relay = placing("skips", 1);
    await m.next(MINUTE, using);
    expect(offers(m)).toEqual([]);
    // It was tried at once, in the same look, and Claude skipped it.
    expect((await sells()).map((o) => [o.type, o.status])).toEqual([["stop", "cancelled"], ["stop", "not-sent"]]);
    for (let i = 0; i < 2; i++) await m.next(MINUTE, using);
    expect(offers(m)).toHaveLength(1);
  });

  it("a sale at the stop, with none held, is asked for again every minute", async () => {
    await bought(db);
    const m = robinhood();
    m.at(18.5);
    const using = holding_(m, () => true);
    for (let i = 0; i < 5; i++) await m.next(MINUTE, using);
    const asked = m.sent.filter((s) => s.tool === "review_equity_order").length;
    expect(asked).toBeGreaterThanOrEqual(4);
    expect(m.placed()).toEqual([]);
    await m.next(MINUTE);
    expect(m.placed()).toHaveLength(1);
  });

  it("with approvals turned on, a stop that works isn't given up for a sale that would wait for you", async () => {
    await bought(db);
    const m = robinhood();
    await m.run();
    m.m.account.tradeApprovals = true;
    m.at(21.6);
    for (let i = 0; i < 5; i++) await m.next(MINUTE);
    expect(m.sent.filter((s) => s.tool === "cancel_equity_order")).toEqual([]);
    expect(offers(m)).toHaveLength(1);
    expect(await check()).toMatchObject({ rule: "tradeApprovals", detail: expect.stringMatching(/until you approve them in its app/) });
  });
});
