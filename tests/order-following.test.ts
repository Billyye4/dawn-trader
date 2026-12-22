// Following an order after it's sent: fills, cancels, and account readings that
// can't be right. A real test database and a pretend broker.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withdraw } from "@/lib/approvals/store";
import type { OrderBroker } from "@/lib/execution/broker";
import { advance } from "@/lib/execution/record";
import type { Behaviour, PretendOrder } from "@/lib/execution/pretend-broker";
import { readKillSwitch, turnOff, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, market, MINUTE, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, NOW, PIN, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
let id: number;
beforeEach(async () => {
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db);
  id = (await addPick(db)).id;
});
const later = (ms: number) => new Date(NOW.getTime() + ms);
const only = () => db.order.findFirstOrThrow({ include: { events: { orderBy: { id: "asc" } } } });
/** An order that's with the broker, just sent. */
async function sent(behave: Behaviour = { fills: [0] }) {
  const m = market(() => behave);
  await approveFast(db, id);
  await m.run(db);
  const step = async (ms: number) => { m.m.now = new Date(m.m.now.getTime() + ms); await m.run(db); return only(); };
  return { ...m, step, at: async (ms: number) => { m.m.now = later(ms); await m.run(db); return only(); } };
}
const tamper = (m: { broker: { book: PretendOrder[] } }, over: Partial<PretendOrder>) => Object.assign(m.broker.book[0], { behaviour: { fills: [over.filledQuantity ?? 0], cancel: "ignored" } }, over);

describe("cancelling what hasn't filled", () => {
  it("waits the whole 10 minutes, then cancels", async () => {
    const m = await sent();
    expect(await m.at(10 * MINUTE - 1)).toMatchObject({ status: "open", cancelReason: null });
    expect(m.broker.cancelCalls).toBe(0);
    expect(await m.at(10 * MINUTE)).toMatchObject({ status: "cancelled", filledQty: 0, cancelReason: "It didn't fill in time.", finishedAt: later(10 * MINUTE) });
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("uses the limit you set", async () => {
    await db.riskLimitChange.create({ data: { key: "entryOrderMinutes", oldValue: 10, newValue: 3, riskier: false, requestedAt: later(-MINUTE), effectiveAt: later(-MINUTE) } });
    const m = await sent();
    expect(await m.at(3 * MINUTE - 1)).toMatchObject({ status: "open" });
    expect(await m.at(3 * MINUTE)).toMatchObject({ status: "cancelled" });
  });

  it("doesn't wait past the close", async () => {
    await db.approval.deleteMany();
    const m = market(() => ({ fills: [0] }));
    await approveFast(db, id);
    await db.approval.updateMany({ data: { expiresAt: later(4 * MINUTE) } }); // as on a day that closes in 4 minutes
    await m.run(db);
    expect(await only()).toMatchObject({ cancelAfter: later(4 * MINUTE) });
    m.m.now = later(4 * MINUTE); await m.run(db);
    expect(await only()).toMatchObject({ status: "cancelled" });
  });

  it("keeps the shares it already has", async () => {
    const m = await sent({ fills: [1, 3] });
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "open", filledQty: 1 });
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "open", filledQty: 3 });
    const o = await m.at(10 * MINUTE);
    expect(o).toMatchObject({ status: "cancelled", filledQty: 3, avgFillPrice: 20.01 });
    expect(o.events.at(-1)?.detail).toBe("Cancelled after 3 of 4 shares filled.");
    expect((await db.portfolioSnapshot.findFirstOrThrow({ orderBy: { ts: "desc" }, include: { positions: true } })).positions).toMatchObject([{ quantity: 3 }]);
  });

  it.each<[string, (m: ReturnType<typeof market>["m"]) => Promise<unknown> | unknown, RegExp]>([
    ["the kill switch turns on", () => turnOn(db, "you", NOW), /kill switch/],
    ["you withdraw the approval", async () => expect(await withdraw(db, id, NOW)).toMatchObject({ ok: true, message: expect.stringMatching(/cancelling/) }), /withdrew/],
    ["the price reaches the stop", (m) => Object.assign(m.quote, { last: 18.01 }), /reached the stop/],
  ])("at once, when %s", async (_name, happens, reason) => {
    const m = await sent();
    await happens(m.m);
    const o = await m.step(30 * SECOND);
    expect(o.status).toBe("cancelled");
    expect(o.cancelReason).toMatch(reason);
  });

  it("a price just above the stop doesn't cancel it", async () => {
    const m = await sent();
    m.m.quote.last = 18.02;
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "open", cancelReason: null });
  });

  it("turning the kill switch on and off again still cancels it", async () => {
    await setFirstPin(db, PIN, NOW);
    const m = await sent();
    await turnOn(db, "you", NOW); expect((await turnOff(db, PIN, NOW)).ok).toBe(true);
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "cancelled" });
  });

  it("once decided, stands even if the price recovers, and a failed cancel is asked for again", async () => {
    const m = await sent({ fills: [0], cancel: "fails" });
    m.m.quote.last = 18;
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "open", cancelReason: "The price reached the stop." });
    m.m.quote.last = 20;
    await m.step(30 * SECOND);
    expect(m.broker.cancelCalls).toBe(2);
    m.broker.book[0].behaviour.cancel = "works";
    const o = await m.step(30 * SECOND);
    expect(o.status).toBe("cancelled");
    expect(o.events.filter((e) => e.detail.startsWith("Cancelling"))).toHaveLength(1);
  });

  it("one that still won't cancel after 5 minutes stops Dawn, once", async () => {
    const m = await sent({ fills: [0], cancel: "ignored" });
    await m.at(10 * MINUTE);
    expect((await readKillSwitch(db)).on).toBe(false);
    const o = await m.at(15 * MINUTE);
    expect(o.problem).toMatch(/still open/);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem" });
    const { problemAt } = o;
    const again = await m.at(16 * MINUTE);
    expect(again.problemAt).toEqual(problemAt); // one problem, one alert
    expect(again.events.filter((e) => e.detail.includes("still open"))).toHaveLength(1);
  });

  it("a fill that arrives while it's cancelling is kept", async () => {
    const m = await sent({ fills: [0, 4] });
    await turnOn(db, "you", NOW);
    vi.spyOn(m.broker, "cancel").mockRejectedValue(new Error("already filled"));
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "filled", filledQty: 4 });
  });

  it("is still asked for when the account can't be read", async () => {
    const m = await sent();
    await turnOn(db, "you", NOW);
    vi.spyOn(m.broker, "look").mockRejectedValue(new Error("down"));
    await m.step(30 * SECOND);
    expect(m.broker.cancelCalls).toBe(1);
    expect(m.broker.book[0].state).toBe("cancelled");
  });
});

describe("readings that can't be right stop Dawn and change nothing", () => {
  it.each<[string, Partial<PretendOrder>, RegExp]>([
    ["more shares filled than ordered", { filledQuantity: 5, state: "partially_filled", avgFillPrice: 20 }, /more shares/],
    ["a state it doesn't know", { state: "teleported" }, /doesn't know/],
    ["another stock", { symbol: "OTHR" }, /isn't the one Dawn sent/],
    ["a sale", { side: "sell" }, /isn't the one Dawn sent/],
    ["another size", { quantity: 40 }, /isn't the one Dawn sent/],
    ["another price", { limitCents: 2500 }, /isn't the one Dawn sent/],
  ])("%s", async (_name, over, problem) => {
    const m = await sent();
    const real = m.broker.look.bind(m.broker);
    vi.spyOn(m.broker, "look").mockImplementation(async (s) => { const l = await real(s); return { ...l, orders: l.orders.map((o) => ({ ...o, ...over })) }; });
    const o = await m.step(30 * SECOND);
    expect(o).toMatchObject({ status: "open", filledQty: 0 });
    expect(o.problem).toMatch(problem);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem" });
  });

  it("a fill above the price limit is kept, but stops Dawn", async () => {
    const m = await sent();
    tamper(m, { state: "queued", filledQuantity: 4, avgFillPrice: 20.05 });
    const o = await m.step(30 * SECOND);
    expect(o).toMatchObject({ status: "filled", filledQty: 4, avgFillPrice: 20.05 });
    expect(o.problem).toMatch(/above its price limit/);
    expect((await readKillSwitch(db)).on).toBe(true);
  });

  it("an average that's only rounded up isn't above it", async () => {
    const m = await sent();
    tamper(m, { filledQuantity: 4, avgFillPrice: 20.0149 });
    expect((await m.step(30 * SECOND)).problem).toBeNull();
  });

  it("a finished order isn't looked at again, even if the account changes its mind", async () => {
    const m = await sent({ fills: [4] });
    await m.step(30 * SECOND);
    tamper(m, { state: "queued", filledQuantity: 0 });
    expect(await m.step(30 * SECOND)).toMatchObject({ status: "filled", filledQty: 4 });
  });
});

describe("recording a change", () => {
  it("does nothing if the order moved on since it was read", async () => {
    await sent();
    const stale = await db.order.findFirstOrThrow();
    expect(await advance(db, stale, { status: "open", filledQty: 2, detail: "Made up" }, NOW)).toBe(true);
    const events = await db.orderEvent.count();
    expect(await advance(db, stale, { status: "cancelled", detail: "Made up" }, NOW)).toBe(false);
    expect(await only()).toMatchObject({ status: "open", filledQty: 2 });
    expect(await db.orderEvent.count()).toBe(events);
  });
  it("refuses a change that isn't allowed", async () => {
    await sent();
    const o = await db.order.findFirstOrThrow();
    await expect(advance(db, o, { status: "sending", detail: "Made up" }, NOW)).rejects.toThrow(/can't go from open to sending/);
    await expect(advance(db, { ...o, status: "filled" }, { status: "filled", detail: "Made up" }, NOW)).rejects.toThrow(/can't go/);
  });
});

describe("when the account can't be read", () => {
  it("waits 5 minutes from the last good reading, then stops Dawn", async () => {
    const m = await sent();
    await m.at(MINUTE);
    vi.spyOn(m.broker, "look").mockRejectedValue(new Error("down"));
    await m.at(6 * MINUTE - 1);
    expect((await readKillSwitch(db)).on).toBe(false);
    expect((await m.at(6 * MINUTE)).problem).toMatch(/hasn't been able to read/);
    expect((await readKillSwitch(db)).on).toBe(true);
  });
  it("an account without the order counts as not read", async () => {
    const m = await sent();
    m.broker.book.length = 0;
    expect((await m.at(5 * MINUTE)).problem).toMatch(/hasn't been able to read/);
  });
  it("looks that failed don't count towards giving up on an unknown order", async () => {
    const m = await sent({ accept: "no", answer: "lost" });
    vi.spyOn(m.broker as OrderBroker, "look").mockResolvedValue({ nonsense: true } as never);
    for (let i = 1; i < 10; i++) await m.at(i * MINUTE);
    expect(await only()).toMatchObject({ status: "unknown", looks: 0 });
  });
});
