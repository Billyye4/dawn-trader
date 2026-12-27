// Stops held at the broker: when one is placed, at what price, when it moves,
// and how Dawn and the broker never sell the same shares twice.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dayTradeActivity } from "@/lib/checklist/day-trades";
import { loadOrders } from "@/lib/checklist/dry-run";
import { ownOrders, ownSales } from "@/lib/execution/activity";
import { openEntries } from "@/lib/execution/entries";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { couldBe, samePrices } from "@/lib/execution/link";
import { settleNotSent } from "@/lib/execution/track";
import { haltEverything, readKillSwitch, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, bought, holding, MINUTE, SECOND, UUID } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, NOW, PIN, reset } from "./helpers/picks";
import { answering, noted, offers, sold, stopMarket } from "./helpers/stops";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await addStock(db, "TEST"); await addAccount(db); });

const sells = () => db.order.findMany({ where: { side: "sell" }, orderBy: { id: "asc" } });
const stops = () => db.order.findMany({ where: { type: "stop" }, orderBy: { id: "asc" } });
const check = () => db.exitCheck.findFirstOrThrow();
const on = async () => (await readKillSwitch(db)).on;
const TODAY = new Date(NOW.getTime() - 60 * MINUTE);
/** Only stops, or only Dawn's own sales, behave this way. */
const stopsOnly = (b: Behaviour) => (o: { type: string }) => (o.type === "stop" ? b : {});
const salesOnly = (b: Behaviour) => (o: { type: string }) => (o.type === "stop" ? {} : b);

describe("placing one", () => {
  it("leaves one for the shares it bought, at the approved stop, and only once", async () => {
    const entry = await bought(db);
    const m = stopMarket(db);
    expect(await m.run(db)).toEqual([`stop for order ${entry.id}: sent`]);
    expect(m.broker.book).toMatchObject([{ side: "sell", quantity: 4, stopCents: 1900, limitCents: null, key: expect.stringMatching(UUID), state: "queued" }]);
    expect(await stops()).toMatchObject([{ entryId: entry.id, suggestionId: null, attempt: 1, type: "stop", reason: "stop", status: "open", quantity: 4, limitCents: 1900, stopCents: 1900, targetCents: 2150 }]);
    await m.passes(10, 5 * MINUTE);
    expect(m.broker.placeCalls).toBe(1);
    expect(await on()).toBe(false); // its own stop isn't an order it doesn't know
    expect(await check()).toMatchObject({ rule: "crossed", dueSince: null });
  });

  it("from an approval to a stop: the day it's bought, at twice the stop's distance", async () => {
    const { id } = await addPick(db);
    await approveFast(db, id);
    const m = stopMarket(db, 20, { held: 0 });
    await m.run(db); // the buy goes out
    await m.next(); // it fills, and the stop follows in the same pass
    expect((await db.order.findMany({ orderBy: { id: "asc" } })).map((o) => [o.side, o.type, o.status, o.limitCents])).toEqual([["buy", "limit", "filled", 2001], ["sell", "stop", "open", 2001 - 2 * 200]]);
  });

  it("a part-filled buy gets one only once it's finished, for the shares it bought", async () => {
    const { id } = await addPick(db);
    await approveFast(db, id);
    const m = stopMarket(db, 20, { held: 0, behave: (o) => (o.side === "buy" ? { fills: [0, 2] } : {}) });
    await m.run(db);
    await m.passes(6, MINUTE);
    expect((await db.order.findFirstOrThrow({ where: { side: "buy" } })).filledQty).toBe(2);
    expect(await stops()).toEqual([]);
    expect((await check()).rule).not.toBe("no-stop"); // Dawn is watching it, and nothing is wrong
    await m.passes(6, MINUTE); // the buy is cancelled after 10 minutes
    expect(await stops()).toMatchObject([{ quantity: 2, status: "open" }]);
  });

  it("never where the broker can't hold one", async () => {
    await bought(db);
    const m = stopMarket(db);
    const without = new Proxy(m.broker, { get: (t, k) => { if (k === "holdsStops") return false; const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v; } });
    for (let i = 0; i < 5; i++) { await m.run(db, without); m.m.pass(MINUTE); }
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "crossed", detail: null });
  });

  it("only while the market is open", async () => {
    await bought(db);
    const m = stopMarket(db);
    for (const time of ["2027-01-05T14:29:00Z", "2027-01-05T21:00:00Z", "2027-01-09T17:00:00Z"]) { m.m.now = new Date(time); await m.run(db); }
    expect(m.broker.placeCalls).toBe(0);
    m.m.now = new Date("2027-01-11T14:30:00Z"); await m.run(db);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("each buy of a stock gets its own, and together they never cover more than the account holds", async () => {
    await bought(db); await bought(db, { stopCents: 1850 });
    const m = stopMarket(db, 20, { held: 8 });
    await m.run(db);
    expect((await stops()).map((s) => [s.quantity, s.limitCents])).toEqual([[4, 1900], [4, 1850]]);
    // With only 6 in the account, there are 2 left for the second one, which needs 4.
    await reset(db); await addStock(db, "TEST"); await addAccount(db); await bought(db); await bought(db);
    const less = stopMarket(db, 20, { held: 6 });
    await less.run(db); await less.passes(3, MINUTE);
    expect(await stops()).toHaveLength(1);
    expect(await db.exitCheck.findMany({ orderBy: { entryId: "asc" } })).toMatchObject([{ rule: "crossed" }, { rule: "no-stop", detail: expect.stringContaining("fewer shares") }]);
  });

  it("not when Robinhood would hold it for your approval, and then it buys nothing either", async () => {
    await bought(db, { symbol: "OTHER" });
    const { id } = await addPick(db);
    await approveFast(db, id);
    const m = stopMarket(db, 20, { held: 0 });
    m.m.account.positions = [holding(4, "OTHER")];
    m.m.account.tradeApprovals = true;
    await m.passes(4);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining("for your approval") });
    expect(await db.riskEvent.findFirst({ where: { suggestionId: id } })).toMatchObject({ rule: "tradeApprovals", detail: expect.stringContaining("wouldn't be protected") });
    m.m.account.tradeApprovals = false;
    await m.passes(12, MINUTE);
    expect(m.broker.book.map((o) => o.symbol).sort()).toEqual(["OTHER", "TEST", "TEST"]);
  });

  it("not when the severe level would be below zero", async () => {
    await bought(db, { startedAt: TODAY, stopCents: 900 });
    const m = stopMarket(db);
    await m.passes(3, MINUTE);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining("too low") });
  });

  it.each([
    ["a stop limit, which may never sell", { limitCents: 1880 }, "price"], ["another price", { stopCents: 1800 }, "stop price"], ["fewer shares", { quantity: 3 }, "number of shares"], ["nothing readable", { quantity: "4" }, null],
  ] as const)("a preview that shows %s sends nothing and stops Dawn", async (_, preview, named) => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ preview }) });
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "order-problem", exitsHalted: false });
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining(named ? `different ${named}` : "couldn't be read") });
  });

  it("a preview nobody answers is tried again a minute later", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db, answering(m.broker, "preview", () => { throw new Error("timeout"); }));
    expect(await stops()).toEqual([]);
    expect(await on()).toBe(false);
    await m.next(30 * SECOND); expect(await stops()).toEqual([]);
    await m.next(30 * SECOND); expect(await stops()).toHaveLength(1);
  });

  it("not after checks that took over a minute", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db, noted(m.broker, (call) => { if (call === "preview") m.m.pass(61 * SECOND); }).using);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining("too long") });
  });

  it("not at a price that already reached it: Dawn sells instead", async () => {
    await bought(db);
    const m = stopMarket(db, 20);
    // The price falls between the first look and the reading right before the stop.
    await m.run(db, noted(m.broker, (call) => { if (call === "fresh") m.at(18.95); }).using);
    expect(m.broker.placeCalls).toBe(0);
    await m.next();
    expect(await sells()).toMatchObject([{ type: "limit", reason: "stop" }]);
  });
});

describe("placing one, step by step", () => {
  it("a price that jumps to the target right before it's placed: sold, with no stop first", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db, noted(m.broker, (call) => { if (call === "fresh") m.at(21.6); }).using);
    expect(m.broker.placeCalls).toBe(0);
    await m.next();
    expect(await sells()).toMatchObject([{ type: "limit", reason: "target" }]);
  });

  it("a reason that takes time to change isn't asked about every minute", async () => {
    await bought(db);
    const m = stopMarket(db);
    m.m.account.tradeApprovals = true;
    const { asked, using } = noted(m.broker);
    for (let i = 0; i < 20; i++) { await m.run(db, using); m.m.pass(30 * SECOND); }
    expect(asked.filter((a) => a === "fresh")).toHaveLength(2); // in 10 minutes
    expect(await check()).toMatchObject({ rule: "no-stop" });
  });

  it("one for the wrong number of shares is replaced", async () => {
    const { id } = await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    await db.order.update({ where: { id }, data: { filledQty: 3 } });
    await m.next(15 * MINUTE);
    expect(offers(m)).toMatchObject([{ quantity: 3, stopCents: 1900 }]);
  });

  it.each([["ignored", "open", "being cancelled"], ["late", "filled", null]] as const)("a move whose cancel is %s asks for nothing new", async (cancel, status, note) => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db, 20, { behave: stopsOnly({ cancel }) });
    await m.run(db);
    m.m.now = new Date("2027-01-06T14:30:00Z");
    const { asked, using } = noted(m.broker);
    await m.run(db, using);
    expect(asked).toContain("cancel");
    expect(asked).not.toContain("preview");
    expect(await stops()).toMatchObject([{ status }]);
    if (note) expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringContaining(note) });
  });

  it("only Dawn or a split ends one, never its age", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: (o) => (o.side === "buy" ? { fills: [0] } : {}) });
    await m.run(db);
    await db.order.updateMany({ where: { type: "stop" }, data: { cancelAfter: NOW } });
    const { id } = await addPick(db);
    await approveFast(db, id);
    await m.passes(4); // the buy keeps Dawn looking at every open order
    expect(m.broker.cancelCalls).toBe(0);
    expect(offers(m)).toHaveLength(1);
  });

  it("no buy while Dawn can't read whether Robinhood holds orders for approval", async () => {
    const { id } = await addPick(db);
    await approveFast(db, id);
    const m = stopMarket(db, 20, { held: 0 });
    m.m.account.tradeApprovals = undefined;
    await m.passes(3);
    expect(m.broker.placeCalls).toBe(0);
    expect(await db.riskEvent.findFirst()).toMatchObject({ rule: "tradeApprovals", detail: expect.stringContaining("couldn't be read") });
  });
});

describe("the plan's example: bought at $20, stop $19, target $21.50", () => {
  it("$18 on the day, $19 from the next open, confirmed gone in between, and the broker sells it alone", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db);
    await m.run(db);
    expect(await stops()).toMatchObject([{ limitCents: 1800, status: "open" }]);
    m.at(18.95); await m.next(15 * MINUTE); // an ordinary dip isn't a day trade
    expect(sold(m)).toBe(0);
    m.at(19.5);
    m.m.now = new Date("2027-01-06T14:29:00Z"); await m.run(db);
    expect(offers(m)).toMatchObject([{ stopCents: 1800 }]); // not before the open
    m.m.now = new Date("2027-01-06T14:30:00Z");
    const { asked, using } = noted(m.broker);
    await m.run(db, using);
    expect(offers(m)).toMatchObject([{ stopCents: 1900, quantity: 4 }]);
    expect(asked.indexOf("cancel")).toBeLessThan(asked.indexOf("place"));
    expect(asked.slice(asked.indexOf("cancel") + 1, asked.indexOf("place"))).toContain("look"); // it made sure
    expect(await stops()).toMatchObject([{ status: "cancelled", cancelReason: "Moving the stop." }, { limitCents: 1900, status: "open", attempt: 2 }]);

    // Dawn is off. The broker sells without it, and Dawn finds out later.
    m.at(18.9); await m.broker.work();
    expect(sold(m)).toBe(4);
    await m.next(3 * 60 * MINUTE);
    expect((await stops())[1]).toMatchObject({ status: "filled", filledQty: 4, avgFillPrice: 18.89 });
    expect(await openEntries(db)).toEqual([]);
    expect(await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } })).toMatchObject({ positions: [] });
    await m.passes(5, MINUTE);
    expect(m.broker.placeCalls).toBe(2);
    expect(await on()).toBe(false);
  });

  it("at the target, the stop goes first, then Dawn sells", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.at(21.6); await m.next(15 * MINUTE);
    expect(offers(m)).toMatchObject([{ limitCents: 2157, stopCents: null }]);
    await m.next();
    expect(sold(m)).toBe(4);
    expect(await sells()).toMatchObject([{ type: "stop", status: "cancelled", cancelReason: "Dawn is selling the shares itself." }, { type: "limit", reason: "target", attempt: 1, status: "filled", filledQty: 4 }]);
  });

  it("the price slips back while the stop is being cancelled: nothing is sold, and the stop goes back", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.at(21.6); m.m.pass(15 * MINUTE);
    await m.run(db, noted(m.broker, (call) => { if (call === "cancel") m.at(20.5); }).using);
    expect(offers(m)).toEqual([]);
    await m.next(); // the very next pass
    expect(offers(m)).toMatchObject([{ stopCents: 1900 }]);
    expect(sold(m)).toBe(0);
  });

  it("a sale that doesn't fill before the price slips back leaves a stop again", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: salesOnly({ fills: [0, 1] }) });
    await m.run(db);
    m.at(21.6); await m.next(15 * MINUTE); // the sale goes out
    await m.next(); m.at(20.5);
    await m.passes(4);
    expect(sold(m)).toBe(1);
    expect(offers(m)).toMatchObject([{ stopCents: 1900, quantity: 3 }]); // only what's left
  });

  it("day 20 works the same way", async () => {
    await bought(db, { startedAt: new Date("2026-12-07T17:30:00Z") });
    const m = stopMarket(db, 20.5);
    m.m.now = new Date("2027-01-05T14:30:00Z"); await m.run(db);
    m.m.now = new Date("2027-01-05T20:50:00Z"); await m.run(db); await m.next();
    expect(sold(m)).toBe(4);
    expect(offers(m)).toEqual([]);
  });
});

describe("the broker sells at the stop", () => {
  it("at whatever is paid after a jump, and that isn't a problem", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.at(17); await m.next(15 * MINUTE);
    expect(await stops()).toMatchObject([{ status: "filled", avgFillPrice: 16.99, problem: null }]);
    expect(await on()).toBe(false);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("in parts: Dawn waits, and never adds a sale of its own", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: stopsOnly({ fills: [0, 1, 1, 3, 4] }) });
    await m.run(db);
    m.at(18.5); await m.next(15 * MINUTE);
    expect(await check()).toMatchObject({ rule: "broker-sells", dueSince: m.m.now });
    m.at(19.5); // back above it, but a triggered stop keeps selling
    await m.passes(6, MINUTE);
    expect(await sells()).toMatchObject([{ type: "stop", status: "filled", filledQty: 4 }]);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("on the day of purchase, at the severe level", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db);
    await m.run(db);
    m.at(17.9); await m.next(15 * MINUTE);
    expect(sold(m)).toBe(4);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("the next morning, a price between the two levels is Dawn's to sell, after the old stop is gone", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db);
    await m.run(db);
    m.at(18.5); m.m.now = new Date("2027-01-06T14:30:00Z");
    await m.run(db); await m.next();
    expect(sold(m)).toBe(4);
    expect(await sells()).toMatchObject([{ type: "stop", limitCents: 1800, status: "cancelled" }, { type: "limit", reason: "stop", status: "filled" }]);
  });
});

describe("a stop that isn't there", () => {
  it("a refused one is said, tried again with growing waits, and Dawn sells at the level itself", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: stopsOnly({ accept: "no" }) });
    await m.run(db);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringMatching(/^No stop is held.*refused.*every minute/) });
    await m.passes(60); // half an hour
    // After 1, 2, 3, 4, 5 minutes and then 5 each: far fewer than 60.
    expect(m.broker.placeCalls).toBeGreaterThan(5);
    expect(m.broker.placeCalls).toBeLessThan(12);
    const before = m.broker.placeCalls;
    m.at(18.9); await m.passes(3);
    expect(sold(m)).toBe(4);
    expect(m.broker.placeCalls).toBe(before + 1);
    expect(await on()).toBe(false);
  });

  it("one the broker ended is replaced, and one it keeps ending isn't placed every pass", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.broker.dropStops("TEST"); await m.next(15 * MINUTE);
    expect((await stops()).map((s) => s.status)).toEqual(["cancelled"]);
    await m.next(MINUTE);
    expect((await stops()).map((s) => s.status)).toEqual(["cancelled", "open"]);
    for (let i = 0; i < 40; i++) { m.broker.dropStops("TEST"); await m.next(); }
    expect(m.broker.placeCalls).toBeLessThan(12);
  });

  it.each(["lost", "garbled"] as const)("a %s answer: it's found in the account, and never sent twice", async (answer) => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ answer }) });
    await m.run(db);
    expect(await stops()).toMatchObject([{ status: "unknown" }]);
    await m.passes(4);
    expect(await stops()).toMatchObject([{ status: "open", brokerId: m.broker.book[0].brokerId }]);
    expect(m.broker.placeCalls).toBe(1);
    expect(await on()).toBe(false);
  });

  it("one that can't be found stops Dawn, blocks any other sale, and after your answer there's a new one", async () => {
    await setFirstPin(db, PIN, NOW);
    await bought(db);
    let lose = true;
    const m = stopMarket(db, 20, { behave: () => (lose ? { accept: "no", answer: "lost" } : {}) });
    await m.run(db); lose = false;
    m.at(18.9); // it should sell, but the stop may exist and be selling
    await m.passes(8);
    expect(m.broker.placeCalls).toBe(1);
    expect(await on()).toBe(true);
    expect(await check()).toMatchObject({ rule: "duplicate", detail: expect.stringContaining("can't be sold twice") });
    m.at(20);
    expect(await settleNotSent(db, (await stops())[0].id, PIN, m.m.now)).toMatchObject({ ok: true });
    await m.passes(4, MINUTE);
    expect((await stops()).map((s) => s.status)).toEqual(["not-sent", "open"]);
  });

  it("one that vanishes from the account's orders counts as maybe there: Dawn stops and sells nothing", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    const hidden = answering(m.broker, "look", (a: { orders: unknown[] }) => ({ ...a, orders: [] }));
    m.at(21.6);
    m.m.pass(15 * MINUTE); await m.run(db, answering(hidden, "cancel", () => undefined));
    expect(await on()).toBe(false); // one bad look proves nothing
    m.at(20);
    for (let i = 0; i < 14; i++) { m.m.pass(MINUTE); await m.run(db, hidden); }
    expect(await on()).toBe(true);
    expect(sold(m)).toBe(0);
    expect(m.broker.placeCalls).toBe(1);
    // It shows again, so it's followed again.
    await m.passes(3, MINUTE);
    expect((await stops())[0]).toMatchObject({ looks: 0 });
  });

  it("three looks in a row without it stop Dawn, one with it starts the count again", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    const hidden = answering(m.broker, "look", (a: { orders: unknown[] }) => ({ ...a, orders: [] }));
    m.m.pass(15 * MINUTE); await m.run(db, hidden); m.m.pass(MINUTE); await m.run(db, hidden);
    await m.next(MINUTE);
    m.m.pass(15 * MINUTE); await m.run(db, hidden); m.m.pass(MINUTE); await m.run(db, hidden);
    expect(await on()).toBe(false);
    m.m.pass(MINUTE); await m.run(db, hidden);
    expect(await on()).toBe(true);
    expect((await stops())[0].problem).toContain("can't find this stop");
  });
});

describe("a cancel", () => {
  it.each(["fails", "ignored"] as const)("that %s: Dawn never sells the shares itself, and stops after 5 minutes", async (cancel) => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: stopsOnly({ cancel }) });
    await m.run(db);
    m.at(21.6); await m.next(15 * MINUTE); await m.passes(8);
    expect(await on()).toBe(false);
    await m.passes(4);
    expect(await on()).toBe(true);
    expect(await sells()).toHaveLength(1);
    expect(sold(m)).toBe(0);
  });

  it("that comes too late: the stop sold, so there's nothing left to sell", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: stopsOnly({ cancel: "late" }) });
    await m.run(db);
    m.at(21.6); await m.next(15 * MINUTE); await m.passes(4);
    expect(await sells()).toMatchObject([{ type: "stop", status: "filled", filledQty: 4 }]);
    expect(sold(m)).toBe(4);
    expect(m.broker.placeCalls).toBe(1);
    expect(await on()).toBe(false);
  });

  it("after part of it sold: Dawn sells only the rest", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db, 20, { behave: stopsOnly({ fills: [1] }) });
    await m.run(db);
    m.at(17.9); await m.broker.work(); // 1 of 4 sold, then trading in it stalls
    m.at(21.6); m.m.now = new Date("2027-01-06T14:30:00Z");
    await m.run(db); await m.next(); await m.next();
    expect(sold(m)).toBe(4);
    expect((await sells()).map((s) => [s.type, s.filledQty])).toEqual([["stop", 1], ["limit", 3]]);
  });
});

describe("the kill switch", () => {
  it("leaves stops where they are, and still places and moves them", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db);
    await turnOn(db, "you", NOW);
    await m.run(db);
    expect(offers(m)).toMatchObject([{ stopCents: 1800 }]);
    m.m.now = new Date("2027-01-06T14:30:00Z"); await m.run(db);
    expect(offers(m)).toMatchObject([{ stopCents: 1900 }]);
  });

  it("\"Halt everything\" sends nothing, but the stop stays, can sell, and Dawn notices", async () => {
    await bought(db, { startedAt: TODAY });
    const m = stopMarket(db);
    await m.run(db);
    await haltEverything(db, "you", NOW);
    m.m.now = new Date("2027-01-06T14:30:00Z");
    const { asked, using } = noted(m.broker);
    for (let i = 0; i < 40; i++) { await m.run(db, using); m.m.pass(MINUTE); }
    expect(offers(m)).toMatchObject([{ stopCents: 1800 }]);
    expect(asked.filter((a) => a !== "look")).toEqual([]);
    expect(asked.length).toBeLessThanOrEqual(3); // every 15 minutes
    m.at(17.5); await m.next(15 * MINUTE);
    expect(await stops()).toMatchObject([{ status: "filled", filledQty: 4 }]);
    expect(await openEntries(db)).toEqual([]);
  });

  it("halting while a stop is on its way out stops asking, and it's still protected", async () => {
    await bought(db);
    let cancel: Behaviour["cancel"] = "ignored";
    const m = stopMarket(db, 20, { behave: (o) => (o.type === "stop" ? { get cancel() { return cancel; } } as Behaviour : {}) });
    await m.run(db);
    m.at(21.6); await m.next(15 * MINUTE);
    expect(m.broker.cancelCalls).toBeGreaterThan(0);
    await haltEverything(db, "you", m.m.now); cancel = "works";
    const before = m.broker.cancelCalls;
    await m.passes(20);
    expect(m.broker.cancelCalls).toBe(before);
    expect(offers(m)).toHaveLength(1);
    await db.killSwitchChange.create({ data: { at: m.m.now, on: false, source: "you" } });
    await m.passes(3); // it carries on where it was
    expect(sold(m)).toBe(4);
  });

  it("halting right before a stop is written down sends nothing", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db, noted(m.broker, async (call) => { if (call === "preview") await haltEverything(db, "you", NOW); }).using);
    expect(m.broker.placeCalls).toBe(0);
    expect(await stops()).toEqual([]);
  });
});

describe("other orders of the same stock", () => {
  it("a held stop doesn't count as an order under way, so it blocks no buy; one with no answer does", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    expect((await ownOrders(db, NOW, NOW, NOW)).unfinished).toEqual([]);
    const { id } = await addPick(db);
    await approveFast(db, id);
    await m.passes(2);
    expect(m.broker.book.filter((o) => o.side === "buy")).toHaveLength(1);
    await db.order.updateMany({ where: { type: "stop" }, data: { status: "unknown" } });
    expect((await ownOrders(db, NOW, NOW, NOW)).unfinished).toContain("TEST");
  });

  it("one buy's target is sold while another buy's stop stays", async () => {
    const low = await bought(db, { targetCents: 2100 }); const high = await bought(db, { targetCents: 2300 });
    const m = stopMarket(db, 20, { held: 8 });
    await m.run(db);
    m.at(21.2); await m.next(15 * MINUTE); await m.next();
    expect(sold(m)).toBe(4);
    expect(await openEntries(db)).toMatchObject([{ entry: { id: high.id }, stop: { status: "open", quantity: 4 } }]);
    expect((await sells()).filter((s) => s.entryId === low.id).map((s) => s.status)).toEqual(["cancelled", "filled"]);
  });

  it("the database itself refuses a second unfinished sale of one buy", async () => {
    const entry = await bought(db);
    const row = (key: string, type: string, finishedAt: Date | null = null) => db.order.create({ data: { entryId: entry.id, attempt: 1, type, key, symbol: "TEST", side: "sell", quantity: 4, limitCents: 1900, stopCents: 1900, targetCents: 2150, switchId: 0, status: "open", startedAt: NOW, cancelAfter: NOW, finishedAt } });
    const first = await row("a", "stop");
    await expect(row("b", "limit")).rejects.toMatchObject({ code: "P2002" });
    await db.order.update({ where: { id: first.id }, data: { finishedAt: NOW } });
    await row("b", "limit");
    await expect(row("c", "limit", NOW)).rejects.toMatchObject({ code: "P2002" }); // the same try twice
  });
});

describe("what a stop's sale means for the next buy", () => {
  const at = (iso: string) => new Date(iso);
  /** A stop placed and sold at these times, as Dawn has it and as the account shows it. */
  const placed = async (startedAt: Date, soldAt: Date | null) => {
    const entry = await bought(db, { startedAt: at("2026-12-01T15:00:00Z"), avgFillPrice: 20 });
    await db.order.create({ data: { entryId: entry.id, attempt: 1, type: "stop", reason: "stop", key: "s", brokerId: "b", symbol: "TEST", side: "sell", quantity: 4, limitCents: 1900, stopCents: 1900, targetCents: 2150, switchId: 0, startedAt, cancelAfter: NOW,
      status: soldAt ? "filled" : "open", filledQty: soldAt ? 4 : 0, avgFillPrice: soldAt ? 18.9 : null, finishedAt: soldAt } });
    await db.brokerOrder.create({ data: { brokerId: "b", symbol: "TEST", side: "sell", quantity: 4, state: soldAt ? "filled" : "queued", createdAt: startedAt, firstSeenAt: startedAt, lastSeenAt: startedAt, placedByDawn: true } });
  };
  const buy = (createdAt: Date) => db.brokerOrder.create({ data: { brokerId: `buy-${createdAt.getTime()}`, symbol: "TEST", side: "buy", quantity: 1, state: "filled", createdAt, firstSeenAt: createdAt, lastSeenAt: createdAt } });
  const activity = async () => dayTradeActivity(await loadOrders(db, [{ priceObservedAt: NOW }]), NOW);

  it("one that only waits was never sold", async () => {
    await placed(NOW, null); await buy(NOW);
    expect(await activity()).toEqual({ count: 0, boughtToday: ["TEST"], soldToday: [] });
  });

  it("one that sold weeks after it was placed counts on the day it sold", async () => {
    await placed(at("2026-12-02T14:30:00Z"), NOW); await buy(NOW);
    expect(await activity()).toEqual({ count: 1, boughtToday: ["TEST"], soldToday: ["TEST"] });
  });

  it("one that sold on the day of purchase counts, even if Dawn only noticed the next morning, and once if it noticed at once", async () => {
    await placed(at("2027-01-04T15:00:00Z"), NOW); await buy(at("2027-01-04T14:50:00Z"));
    await db.brokerOrder.create({ data: { brokerId: "second", symbol: "TEST", side: "buy", quantity: 1, state: "filled", createdAt: at("2027-01-04T14:55:00Z"), firstSeenAt: NOW, lastSeenAt: NOW } });
    expect(await activity()).toMatchObject({ count: 1 });
    await db.order.updateMany({ where: { type: "stop" }, data: { finishedAt: at("2027-01-04T16:00:00Z") } });
    expect(await activity()).toMatchObject({ count: 1, soldToday: [] });
  });

  it("its loss counts from the day it sold, however old the stop was", async () => {
    await placed(at("2026-11-25T14:30:00Z"), at("2027-01-04T15:00:00Z")); // 41 days old, sold yesterday
    expect(await ownSales(db, at("2027-01-05T14:00:00Z"), NOW)).toMatchObject({ lost24hCents: 440, soldAtLoss30d: ["TEST"] });
    expect(await ownSales(db, at("2027-02-04T14:00:00Z"), NOW)).toMatchObject({ lost24hCents: 0, soldAtLoss30d: [] });
  });
});

describe("recognizing one in the account", () => {
  const stop = { key: "k", symbol: "TEST", side: "sell", type: "stop", quantity: 4, limitCents: 1900, startedAt: NOW };
  const seen = { brokerId: "b", symbol: "TEST", side: "sell" as const, quantity: 4, state: "queued", createdAt: NOW, placedAgent: null, agentInitiated: true };
  it.each([
    ["the same stop", { stopCents: 1900, limitCents: null }, true, false], ["another stop price", { stopCents: 1800, limitCents: null }, false, false],
    ["a stop limit order", { stopCents: 1900, limitCents: 1900 }, false, false], ["a limit sale at that price", { stopCents: null, limitCents: 1900 }, false, true],
    ["no prices at all", {}, true, true],
  ] as const)("%s", (_, prices, isStop, isLimit) => {
    expect(couldBe(stop, { ...seen, ...prices })).toBe(isStop);
    expect(samePrices(stop, prices)).toBe(isStop);
    expect(couldBe({ ...stop, type: "limit" }, { ...seen, ...prices })).toBe(isLimit);
  });
});

