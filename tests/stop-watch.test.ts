// Around the stops at the broker: how often Dawn looks, what happens on days
// it's off, on a stock split, what it warns about, and the database change.

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dueAlerts } from "@/lib/alerts/collect";
import { openEntries } from "@/lib/execution/entries";
import { canWait, HELD_EVERY_MS, lastClose, openedSince } from "@/lib/execution/stops";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { haltEverything, readKillSwitch } from "@/lib/kill-switch";
import { bought, holding, MINUTE, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addStock, CEILINGS, NOW, reset } from "./helpers/picks";
import { answering, noted, offers, sold, stopMarket, type StopMarket } from "./helpers/stops";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await addStock(db, "TEST"); await addAccount(db); });

const stops = () => db.order.findMany({ where: { type: "stop" }, orderBy: { id: "asc" } });
const check = () => db.exitCheck.findFirstOrThrow();
/** How often the broker is asked for prices in this many minutes of passes every 30 seconds. */
async function looks(m: StopMarket, minutes: number) {
  const { asked, using } = noted(m.broker);
  for (let i = 0; i < minutes * 2; i++) { m.m.pass(30 * SECOND); await m.run(db, using); }
  return asked.filter((a) => a === "look").length;
}

describe("how often Dawn looks", () => {
  it.each([
    ["the stop is held", 20, 4], ["just outside 2% of the target ($21.07)", 21.06, 4], ["within 2% of the target", 21.07, 60], ["almost at the target", 21.49, 60],
  ] as const)("%s: %d takes %d looks an hour", async (_, price, count) => {
    await bought(db);
    const m = stopMarket(db, price);
    await m.run(db);
    expect(await looks(m, 60)).toBe(count);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("every minute while no stop is held", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ accept: "no" }) });
    await m.run(db);
    expect(await looks(m, 30)).toBeGreaterThanOrEqual(30);
  });

  it("one stock that needs it is enough for a minute", async () => {
    await bought(db); await bought(db, { symbol: "OTHER" });
    const m = stopMarket(db, 20);
    m.m.account.positions = [holding(4), holding(4, "OTHER")];
    m.m.quotes = { OTHER: { last: 21.4, bid: 21.39, ask: 21.41, previousClose: 20 } };
    await m.run(db);
    expect(await looks(m, 10)).toBe(10);
  });

  it("closely while a stop is selling, even once the price is back above it", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ fills: [0, 1, 1, 1] }) });
    await m.run(db);
    m.at(18.9); await m.next(15 * MINUTE); m.at(20);
    expect(await looks(m, 10)).toBeGreaterThanOrEqual(9);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("every minute while one that was reached doesn't sell", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ fills: [0] }) });
    await m.run(db);
    m.at(18.9); await m.next(15 * MINUTE);
    expect(await looks(m, 10)).toBe(10);
  });

  it("every minute on trading day 20", async () => {
    const entry = await bought(db);
    const m = stopMarket(db, 20);
    await m.run(db);
    await db.order.update({ where: { id: entry.id }, data: { startedAt: new Date("2026-12-07T17:30:00Z") } });
    m.m.now = new Date("2027-01-05T18:00:00Z"); await m.run(db);
    const [open] = await openEntries(db);
    expect(open.stop).toMatchObject({ status: "open" });
    expect(canWait(open, new Date("2027-01-04T18:00:00Z"))).toBe(true);
    expect(canWait(open, new Date("2027-01-05T20:50:00Z"))).toBe(false);
  });

  it("a stop missing from one look is looked for again a minute later", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.m.pass(15 * MINUTE); await m.run(db, answering(m.broker, "look", (a: { orders: unknown[] }) => ({ ...a, orders: [] })));
    expect(await looks(m, 1)).toBe(1);
    expect((await stops())[0].looks).toBe(0);
  });

  it("the first look of a day never waits for a look made while the market was closed", () => {
    const at = (t: string) => new Date(t);
    expect(openedSince(at("2027-01-05T14:29:59Z"), at("2027-01-05T14:30:00Z"))).toBe(true);
    expect(openedSince(at("2027-01-05T14:30:00Z"), at("2027-01-05T14:31:00Z"))).toBe(false);
    expect(openedSince(at("2027-01-05T14:20:00Z"), at("2027-01-05T14:29:00Z"))).toBe(false);
    expect(openedSince(at("2027-01-08T20:00:00Z"), at("2027-01-09T16:00:00Z"))).toBe(false); // Saturday
  });
});

describe("days Dawn is off", () => {
  it("knows when the market last closed", () => {
    const closed = (now: string) => lastClose(new Date(now)).toISOString();
    expect(closed("2027-01-05T17:30:00Z")).toBe("2027-01-04T21:00:00.000Z");
    expect(closed("2027-01-05T21:00:00Z")).toBe("2027-01-05T21:00:00.000Z");
    expect(closed("2027-01-10T17:00:00Z")).toBe("2027-01-08T21:00:00.000Z"); // Sunday
    expect(closed("2026-12-24T18:30:00Z")).toBe("2026-12-24T18:00:00.000Z"); // closed at 1 PM
    expect(closed("2026-12-25T17:00:00Z")).toBe("2026-12-24T18:00:00.000Z"); // Christmas
  });

  it("looks once after the close, so a stop that sold late isn't noticed only the next morning", async () => {
    await bought(db);
    const m = stopMarket(db);
    m.m.now = new Date("2027-01-05T20:50:00Z"); await m.run(db);
    m.at(18.9); await m.broker.work(); // 3:59 PM
    m.m.now = new Date("2027-01-05T21:00:10Z");
    const { asked, using } = noted(m.broker);
    await m.run(db, using);
    expect(await stops()).toMatchObject([{ status: "filled", filledQty: 4 }]);
    const count = asked.length;
    for (let i = 0; i < 20; i++) { m.m.pass(10 * MINUTE); await m.run(db, using); }
    expect(asked.length).toBe(count);
  });

  it("one that's still held is looked at once a night, not all night", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.m.now = new Date("2027-01-05T21:00:10Z");
    const { asked, using } = noted(m.broker);
    for (let i = 0; i < 60; i++) { await m.run(db, using); m.m.pass(10 * MINUTE); }
    expect(asked).toEqual(["look"]);
  });

  it("a broker that can't be read after the close is asked again a minute later, and nothing breaks", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.m.now = new Date("2027-01-05T21:00:10Z");
    const down = answering(m.broker, "look", () => { throw new Error("down"); });
    await m.run(db, down); m.m.pass(MINUTE); await m.run(db);
    expect((await stops())[0].lastLookAt).toEqual(m.m.now);
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("off for a holiday week: the stop from the day of purchase stays, then moves at the first open Dawn sees", async () => {
    await bought(db, { startedAt: new Date("2026-12-24T17:00:00Z") });
    const m = stopMarket(db);
    m.m.now = new Date("2026-12-24T17:30:00Z"); await m.run(db);
    expect(offers(m)).toMatchObject([{ stopCents: 1800 }]);
    m.m.now = new Date("2026-12-25T17:00:00Z"); await m.run(db); // Christmas
    expect(offers(m)).toMatchObject([{ stopCents: 1800 }]);
    m.m.timer = { at: null };
    m.m.now = new Date("2026-12-31T15:00:00Z"); await m.run(db);
    expect(offers(m)).toMatchObject([{ stopCents: 1900 }]);
  });

  it("sold while the PC was off for days: found at once, and never sold again", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    m.at(18.9); await m.broker.work(); m.at(25);
    m.m.now = new Date("2027-01-12T15:00:00Z"); m.m.timer.at = null;
    await m.run(db); await m.passes(3);
    expect(await openEntries(db)).toEqual([]);
    expect(m.broker.placeCalls).toBe(1);
    expect(sold(m)).toBe(4);
  });
});

describe("a stock split", () => {
  const TWO = { num: 2, den: 1 };
  const YESTERDAY = new Date("2027-01-04T20:00:00Z");
  const yesterday = (quantity: number) => db.portfolioSnapshot.create({ data: { ts: YESTERDAY, accountValue: 1000, cash: 500, buyingPower: 500, positions: { create: { symbol: "TEST", quantity, marketValue: quantity * 20 } } } });

  it.each(["end", "stay"] as const)("the broker's old stop: %s. Dawn ends with one on the new scale", async (left) => {
    await bought(db); await yesterday(4);
    const m = stopMarket(db);
    await m.run(db);
    m.broker.split("TEST", TWO, { stops: left });
    m.at(10.5); // $21 before the split
    // A broker that leaves the old $19 stop would sell at $10.50, so Dawn can only save it by being first. The price arrives with its look.
    if (left === "stay") m.broker.book[0].behaviour = { fills: [0] };
    await m.next(15 * MINUTE);
    if (left === "stay") expect(await db.stockSplit.count()).toBe(1); // in one pass, though the old stop was in the way
    await m.next(); // the very next pass: the broker ending the old one wasn't a failure to wait out
    expect(offers(m)).toMatchObject([{ stopCents: 950, quantity: 8 }]);
    await m.passes(4, MINUTE);
    expect(await db.stockSplit.count()).toBe(1);
    expect(offers(m)).toMatchObject([{ stopCents: 950, quantity: 8 }]);
    expect(sold(m)).toBe(0);
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("no stop is placed while Dawn can't tell whether it split, and Positions says so", async () => {
    await bought(db); await yesterday(4);
    const m = stopMarket(db, 20, { held: 6 }); // 2 more shares, and nothing explains them
    await m.passes(3, MINUTE);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "no-stop", detail: expect.stringMatching(/No stop is held.*may be a stock split/) });
  });

  it("a split the worker saves right before a stop is written down: nothing goes out at the old price", async () => {
    await bought(db, { quantity: 1 }); // 3-for-2 leaves 1 whole share, so only the price gives it away
    const m = stopMarket(db, 20, { held: 1 });
    await m.run(db, noted(m.broker, (call) => (call === "preview" ? db.stockSplit.create({ data: { symbol: "TEST", num: 3, den: 2, foundAt: NOW, proof: "prices" } }) : undefined)).using);
    expect(await openEntries(db)).toMatchObject([{ remaining: 1, stopCents: 1267 }]);
    expect(m.broker.placeCalls).toBe(0);
    expect(await stops()).toEqual([]);
  });

  it("one buy's stop from days ago selling today isn't mistaken for a split", async () => {
    const first = await bought(db); await bought(db, { stopCents: 1700 }); await yesterday(8);
    const m = stopMarket(db, 20, { held: 8 });
    m.m.now = new Date("2027-01-04T17:00:00Z"); await m.run(db); // yesterday, before that reading
    expect(offers(m)).toHaveLength(2);
    m.at(18.5); m.m.now = NOW; await m.run(db);
    expect((await stops()).find((s) => s.entryId === first.id)).toMatchObject({ status: "filled" });
    m.at(21.6); await m.next(15 * MINUTE); await m.passes(2, MINUTE); // the other one's target
    expect(await openEntries(db)).toEqual([]);
    expect(sold(m)).toBe(8);
    expect(await db.stockSplit.count()).toBe(0);
  });
});

describe("alerts", () => {
  const keys = async (now: Date) => (await dueAlerts(db, now, CEILINGS)).filter((e) => e.kind === "exit-problem").map((e) => e.key.split(":")[0]);

  it("no stop for 5 minutes, once, and gone when there's one", async () => {
    await bought(db, { finishedAt: NOW });
    let refuse = true;
    const m = stopMarket(db, 20, { behave: () => (refuse ? { accept: "no" } : {}) });
    await m.run(db);
    await m.passes(4, MINUTE); expect(await keys(m.m.now)).toEqual([]);
    await m.passes(1, MINUTE); expect(await keys(m.m.now)).toEqual(["no-stop"]);
    const key = async () => (await dueAlerts(db, m.m.now, CEILINGS)).map((e) => e.key).filter((k) => k.startsWith("no-stop"));
    const before = await key();
    await m.passes(10, MINUTE);
    expect(await key()).toEqual(before); // the same key, so it's shown once, however many tries fail
    refuse = false; await m.passes(6, MINUTE);
    expect(await keys(m.m.now)).toEqual([]);
  });

  it("nothing in the 15 minutes between looks, but it says so 5 minutes after one is missed", async () => {
    await bought(db);
    const m = stopMarket(db);
    await m.run(db);
    const after = (ms: number) => keys(new Date(NOW.getTime() + ms));
    expect(await after(HELD_EVERY_MS + 5 * MINUTE - 1)).toEqual([]);
    expect(await after(HELD_EVERY_MS + 5 * MINUTE)).toEqual(["exit-unchecked"]);
  });

  it("a stop that was reached and doesn't sell, after 5 minutes", async () => {
    await bought(db);
    const stalled: Behaviour = { fills: [0] };
    const m = stopMarket(db, 20, { behave: () => stalled });
    await m.run(db);
    m.at(18.5); await m.next(15 * MINUTE);
    await m.passes(4, MINUTE); expect(await keys(m.m.now)).toEqual([]);
    await m.passes(1, MINUTE); expect(await keys(m.m.now)).toEqual(["exit-late"]);
    expect(m.broker.placeCalls).toBe(1);
  });

  it("nothing about stops after \"Halt everything\"", async () => {
    await bought(db);
    const m = stopMarket(db, 20, { behave: () => ({ accept: "no" }) });
    await m.passes(3, MINUTE);
    await haltEverything(db, "you", m.m.now);
    expect(await keys(new Date(m.m.now.getTime() + 60 * MINUTE))).toEqual([]);
  });
});

describe("the broker_stops migration", () => {
  it("keeps every order as it was, as a limit order, and refuses a second unfinished sale", () => {
    const root = "prisma/migrations";
    const all = readdirSync(root).filter((f) => /^\d/.test(f)).sort();
    const mine = all.findIndex((f) => f.endsWith("_broker_stops"));
    expect(mine).toBeGreaterThan(0);
    const raw = new DatabaseSync(":memory:");
    const apply = (names: string[]) => names.forEach((n) => raw.exec(readFileSync(path.join(root, n, "migration.sql"), "utf8")));
    apply(all.slice(0, mine));
    raw.exec("PRAGMA foreign_keys = OFF");
    const add = (key: string, side: string, entry: number | null, attempt: number | null, finished: string | null) =>
      raw.prepare(`INSERT INTO "Order" (key, symbol, side, quantity, limitCents, stopCents, targetCents, switchId, status, startedAt, cancelAfter, entryId, attempt, finishedAt) VALUES (?, 'TEST', ?, 4, 2000, 1900, 2150, 0, 'filled', '2026-12-01', '2026-12-01', ?, ?, ?)`).run(key, side, entry, attempt, finished);
    add("buy", "buy", null, null, "2026-12-01"); add("sale-1", "sell", 1, 1, "2026-12-02"); add("sale-2", "sell", 1, 2, null);
    const rows = () => raw.prepare('SELECT * FROM "Order" ORDER BY id').all();
    const before = rows();
    apply(all.slice(mine, mine + 1));
    expect(rows()).toEqual(before.map((r) => ({ ...r, type: "limit" })));
    expect(() => add("sale-3", "sell", 1, 3, null)).toThrow(/UNIQUE/);
    add("sale-4", "sell", 1, 4, "2026-12-03");
    expect(() => add("sale-5", "sell", 1, 4, "2026-12-03")).toThrow(/UNIQUE/);
    add("another buy", "buy", null, null, null); add("and another", "buy", null, null, null); // only sales are limited to one
    raw.close();
  });
});
