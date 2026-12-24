// Stock splits and orders: a split is never sold as a crash, a crash is still
// sold, and shares, stops and losses stay right on both sides of a split.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { checkApproval } from "@/lib/approvals/check";
import { ownSales } from "@/lib/execution/activity";
import type { Fresh, OrderBroker } from "@/lib/execution/broker";
import { splitLines } from "@/lib/execution/describe";
import { leftovers, openEntries } from "@/lib/execution/entries";
import { NOT_HELD_WAIT_MS } from "@/lib/execution/exits";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { dueAlerts, UNPROTECTED_AFTER_MS } from "@/lib/alerts/collect";
import { haltEverything, readKillSwitch } from "@/lib/kill-switch";
import type { Ratio } from "@/lib/splits/ratio";
import { OLD_SCALE, saveSplit, storedCloses } from "@/lib/splits/store";
import { approveFast, bought, holding, market, MINUTE, priced, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, CEILINGS, HISTORY, NOW, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await reset(db); await addStock(db, "TEST"); await addAccount(db); });

const TWO: Ratio = { num: 2, den: 1 };
const TEN_BACK: Ratio = { num: 1, den: 10 };
const YESTERDAY = new Date("2027-01-04T20:00:00Z");
/** The account as Dawn read it yesterday. */
const yesterday = (quantity: number, symbol = "TEST") =>
  db.portfolioSnapshot.create({ data: { ts: YESTERDAY, accountValue: 1000, cash: 500, buyingPower: 500, positions: { create: { symbol, quantity, marketValue: quantity * 20 } } } });

/** Dawn holds `held` shares, bought at $20 with a stop at $19 and a target at $21.50. */
function holdingIt(held = 2, behave: () => Behaviour = () => ({})) {
  const m = market(behave);
  m.m.account.positions = [holding(held)];
  const next = async (ms = 30 * SECOND) => { m.m.pass(ms); return m.run(db); };
  const passes = async (n: number, ms = 30 * SECOND) => { for (let i = 0; i < n; i++) await next(ms); };
  const at = (price: number) => { m.m.quote = priced(price); };
  return { ...m, next, passes, at };
}
/** The same broker, counting how often each thing is asked. */
function counted(broker: OrderBroker) {
  const asked: Record<string, number> = {};
  const using = new Proxy(broker, { get: (t, k) => { const v = Reflect.get(t, k); return typeof v !== "function" ? v : (...a: unknown[]) => { asked[String(k)] = (asked[String(k)] ?? 0) + 1; return (v as (...x: unknown[]) => unknown).apply(t, a); }; } });
  return { asked, using };
}
const sales = () => db.order.findMany({ where: { side: "sell" }, orderBy: { id: "asc" } });
const splits = () => db.stockSplit.findMany();
const check = () => db.exitCheck.findFirstOrThrow();

describe("the plan's example: 2 shares at $20, stop $19, target $21.50, and the price reads $10", () => {
  beforeEach(async () => { await bought(db, { quantity: 2 }); await yesterday(2); });

  it("past prices were halved too: a split, so it keeps 4 shares with a stop at $9.50", async () => {
    const m = holdingIt(2);
    m.at(10); m.broker.split("TEST", TWO);
    expect(await m.run(db)).toEqual([`sale for order ${(await openEntries(db))[0].entry.id}: split`]);
    expect(await splits()).toMatchObject([{ symbol: "TEST", num: 2, den: 1, proof: "prices", foundAt: NOW }]);
    expect(await openEntries(db)).toMatchObject([{ remaining: 4, stopCents: 950, targetCents: 1075, limitCents: 1000, entry: { filledQty: 2, stopCents: 1900, targetCents: 2150 } }]);
    await m.passes(10);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "crossed", lastCents: 1000, dueSince: null });
    expect(await splits()).toHaveLength(1);
  });
  it("then it sells all 4 at the new stop, and the loss is the real one", async () => {
    const m = holdingIt(2);
    m.at(10); m.broker.split("TEST", TWO);
    await m.run(db);
    m.at(9.45); await m.passes(4);
    expect(await sales()).toMatchObject([{ reason: "stop", quantity: 4, filledQty: 4, stopCents: 950, targetCents: 1075, avgFillPrice: 9.44 }]);
    expect(await openEntries(db)).toEqual([]);
    // 4 shares at a cost of $10, sold at $9.44. Without the split's scale it would be over $42.
    expect((await ownSales(db, m.m.now, NOW)).lost24hCents).toBe(4 * 56);
    expect((await readKillSwitch(db)).on).toBe(false);
  });
  it("past prices are late, but the account shows 4 shares and no order explains it: the same", async () => {
    const m = holdingIt(2);
    m.at(10); m.broker.split("TEST", TWO, { prices: false });
    await m.run(db);
    expect(await splits()).toMatchObject([{ proof: "shares" }]);
    expect(await openEntries(db)).toMatchObject([{ remaining: 4, stopCents: 950 }]);
    await m.passes(5);
    expect(m.broker.placeCalls).toBe(0);
    m.at(9.45); await m.passes(3); // past prices are still late
    expect(await sales()).toMatchObject([{ quantity: 4, filledQty: 4 }]);
    expect(await splits()).toHaveLength(1);
  });
  it("no sign of a split: a real crash, so it sells both", async () => {
    const m = holdingIt(2);
    m.at(10);
    await m.run(db); await m.next();
    expect(await splits()).toEqual([]);
    expect(await sales()).toMatchObject([{ reason: "stop", quantity: 2, filledQty: 2, avgFillPrice: 9.99 }]);
    expect((await ownSales(db, m.m.now, NOW)).lost24hCents).toBe(2 * 1001);
  });
});

describe("a split and a sale", () => {
  it("a split and a real fall on the same day still sells, seconds later, at the new stop", async () => {
    await bought(db); const m = holdingIt(4);
    m.at(9.2); m.broker.split("TEST", TWO);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    await m.next(5 * SECOND); // not a minute later
    expect(await sales()).toMatchObject([{ reason: "stop", quantity: 8, stopCents: 950 }]);
  });
  it("sells the shares the account shows when the new ones are late, and the rest when they come", async () => {
    await bought(db); await yesterday(4);
    const m = holdingIt(4);
    m.at(9.2); m.broker.split("TEST", TWO, { shares: false });
    await m.run(db); await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ quantity: 4, filledQty: 4 }]);
    expect(await openEntries(db)).toMatchObject([{ remaining: 4 }]);
    expect(m.broker.book).toHaveLength(1); // never more than it holds
  });
  it("a reverse split jumps over the target, and isn't sold as a gain", async () => {
    await bought(db, { quantity: 20 }); const m = holdingIt(20);
    m.at(200); m.broker.split("TEST", TEN_BACK);
    await m.run(db);
    expect(await openEntries(db)).toMatchObject([{ remaining: 2, stopCents: 19000, targetCents: 21500 }]);
    await m.passes(4);
    expect(m.broker.placeCalls).toBe(0);
    m.at(216); await m.passes(3, MINUTE);
    expect(await sales()).toMatchObject([{ reason: "target", quantity: 2, filledQty: 2 }]);
    expect((await ownSales(db, m.m.now, NOW)).lost24hCents).toBe(0);
  });
  it("a jump that nothing explains waits and alerts you, and sells once the price or the proof is clear", async () => {
    await bought(db, { quantity: 20 }); const m = holdingIt(20);
    m.at(200);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "split", dueSince: NOW, detail: expect.stringContaining("may be a reverse stock split") });
    expect(await db.riskEvent.findMany()).toMatchObject([{ rule: "split" }]);
    m.m.pass(UNPROTECTED_AFTER_MS);
    expect((await dueAlerts(db, m.m.now, CEILINGS)).map((e) => e.kind)).toContain("exit-problem");
    m.broker.split("TEST", TEN_BACK); // now the past prices say so
    await m.next();
    expect(await openEntries(db)).toMatchObject([{ remaining: 2, targetCents: 21500 }]);
    expect((await check()).dueSince).toBeNull();
  });
  it("while it waits, the broker isn't asked every pass, but a fall to the stop sells at once", async () => {
    await bought(db, { quantity: 20 }); const m = holdingIt(20);
    const { asked, using } = counted(m.broker);
    m.at(200);
    await m.run(db, using);
    for (let s = 0; s < 6; s++) { m.m.pass(30 * SECOND); await m.run(db, using); }
    expect(asked).toMatchObject({ look: 4, fresh: 1 }); // prices once a minute, the account once
    m.at(18.9); m.m.pass(MINUTE); await m.run(db, using);
    expect(m.m.now.getTime() - NOW.getTime()).toBeLessThan(NOT_HELD_WAIT_MS);
    expect(await sales()).toMatchObject([{ reason: "stop", quantity: 20 }]);
  });
  it.each([
    ["a stop still sells", 18.9, 1], ["a target waits", 21.6, 0],
  ])("when past prices can't be compared, %s", async (_, price, placed) => {
    await bought(db); const m = holdingIt(4);
    m.m.closes = []; m.at(price);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(placed);
    if (!placed) expect((await check()).rule).toBe("split");
  });
  it("at the stop, a share count nothing explains sells no more than either count", async () => {
    await bought(db); await yesterday(4);
    const m = holdingIt(3); // one is missing
    m.at(18.9); await m.run(db);
    expect(await sales()).toMatchObject([{ quantity: 3 }]);
  });
  it("on day 20, waits for a clear sign too", async () => {
    await bought(db, { startedAt: new Date("2026-12-01T17:30:00Z") });
    const m = holdingIt(4);
    m.m.closes = []; m.at(20.5);
    await m.run(db);
    expect(m.broker.placeCalls).toBe(0);
    m.m.closes = HISTORY; await m.next(NOT_HELD_WAIT_MS);
    expect(await sales()).toMatchObject([{ reason: "time" }]);
  });
  it("two buys of one stock are both moved, once, and neither is sold", async () => {
    await bought(db); await bought(db, { quantity: 2, stopCents: 1800 });
    const m = holdingIt(6);
    m.at(10); m.broker.split("TEST", TWO);
    const { asked, using } = counted(m.broker);
    expect(await m.run(db, using)).toHaveLength(1);
    expect(asked).toMatchObject({ fresh: 1 });
    expect(await db.exitCheck.findMany({ where: { dueSince: { not: null } } })).toEqual([]);
    expect((await openEntries(db)).map((e) => [e.remaining, e.stopCents])).toEqual([[8, 950], [4, 900]]);
    await m.passes(3);
    expect([await splits(), await sales()]).toEqual([[expect.anything()], []]);
  });
  it("a sale from before the split counts on its own scale", async () => {
    await bought(db); await yesterday(4);
    const m = holdingIt(4, () => ({ fills: [1] }));
    m.at(18.9); await m.run(db); await m.next(); // 1 of 4 sold
    m.at(20); await m.passes(4); // the rest is cancelled, and the price recovers
    expect(await openEntries(db)).toMatchObject([{ remaining: 3 }]);
    m.m.behave = () => ({});
    m.at(9.6); m.broker.split("TEST", TWO);
    // Yesterday's account had 4, and today's sale explains the one that's gone.
    m.at(9.4); await m.next(); await m.next(MINUTE);
    expect(await openEntries(db)).toMatchObject([{ remaining: 6, stopCents: 950 }]);
    await m.passes(3);
    expect((await sales()).map((s) => s.filledQty)).toEqual([1, 6]);
    expect(await openEntries(db)).toEqual([]);
  });
  it("an unfinished buy of the stock leaves it unsold and unsplit, and says so", async () => {
    await bought(db); await bought(db, { status: "unknown", filledQty: 0, finishedAt: null, avgFillPrice: null, startedAt: NOW });
    const m = holdingIt(4);
    m.at(10); m.broker.split("TEST", TWO);
    await m.run(db);
    expect([await splits(), await sales()]).toEqual([[], []]);
    expect(await check()).toMatchObject({ rule: "split", detail: expect.stringContaining("split 2-for-1") });
  });
  it("the daily fetch finding it first is enough: nothing is looked for again", async () => {
    await bought(db); const m = holdingIt(4);
    m.broker.split("TEST", TWO); m.at(10);
    await saveSplit(db, "TEST", TWO, "prices", await storedCloses(db, "TEST"), NOW);
    await m.passes(5);
    expect(await splits()).toHaveLength(1);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "crossed" });
  });
  it("a split saved while a sale is being checked stops that sale", async () => {
    await bought(db); const m = holdingIt(4);
    m.at(18.9);
    const late = new Proxy(m.broker, { get: (t, k) => { const v = Reflect.get(t, k); return typeof v !== "function" ? v : async (...a: unknown[]) => { if (k === "preview") await saveSplit(db, "TEST", TWO, "prices", await storedCloses(db, "TEST"), m.m.now); return (v as (...x: unknown[]) => unknown).apply(t, a); }; } });
    await m.run(db, late);
    expect([m.broker.placeCalls, await sales()]).toEqual([0, []]);
  });
  it("nothing is looked for after Halt everything", async () => {
    await bought(db); await haltEverything(db, "you", NOW);
    const m = holdingIt(4); m.at(10); m.broker.split("TEST", TWO);
    await m.run(db);
    expect(await splits()).toEqual([]);
  });
  it("on the day of purchase, a severe loss is measured on the new scale: a small one waits, a big one sells", async () => {
    await bought(db, { startedAt: new Date(NOW.getTime() - 60 * MINUTE), finishedAt: new Date(NOW.getTime() - 60 * MINUTE) });
    const m = holdingIt(4);
    m.at(9.45); // 5.5% down: under the stop, but nowhere near twice its distance
    await saveSplit(db, "TEST", TWO, "prices", await storedCloses(db, "TEST"), NOW);
    m.broker.split("TEST", TWO);
    await m.passes(3, MINUTE);
    expect(m.broker.placeCalls).toBe(0);
    expect(await check()).toMatchObject({ rule: "sameDay" });
    m.at(8.95); await m.passes(3, MINUTE); // over 10% down, twice the stop's distance
    expect(await sales()).toMatchObject([{ reason: "stop", quantity: 8, filledQty: 8 }]);
  });
  it("a split after a sale doesn't change what that sale lost", async () => {
    await bought(db); const m = holdingIt(4);
    m.at(18.9); await m.passes(2);
    const { lost24hCents } = await ownSales(db, m.m.now, NOW);
    expect(lost24hCents).toBe(4 * 111);
    await saveSplit(db, "TEST", TWO, "prices", await storedCloses(db, "TEST"), m.m.now);
    expect((await ownSales(db, new Date(m.m.now.getTime() + MINUTE), NOW)).lost24hCents).toBe(4 * 111);
  });
  it("Positions gets the new share count right away", async () => {
    await bought(db); await yesterday(4);
    const m = holdingIt(4); m.at(10); m.broker.split("TEST", TWO);
    await m.run(db);
    expect(await db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } })).toMatchObject({ positions: [{ symbol: "TEST", quantity: 8, avgCost: 10, marketValue: 80 }] });
    // The next day that reading is the one to compare with, and nothing has changed.
    m.m.now = new Date("2027-01-06T17:00:00Z"); m.at(9.4); await m.next(); await m.next();
    expect(await sales()).toMatchObject([{ quantity: 8, filledQty: 8 }]);
  });
});

describe("parts of a share", () => {
  const THREE_TWO: Ratio = { num: 3, den: 2 };
  it("Dawn keeps the whole ones, and says what's left over, even after they're sold", async () => {
    await bought(db, { quantity: 3 }); const m = holdingIt(3);
    m.at(12.5); m.broker.split("TEST", THREE_TWO);
    await m.run(db);
    expect(await openEntries(db)).toMatchObject([{ remaining: 4, stopCents: 1267, targetCents: 1433 }]);
    expect(await leftovers(db)).toEqual([{ symbol: "TEST", quantity: expect.closeTo(0.5) }]);
    await m.passes(4);
    expect(await sales()).toMatchObject([{ quantity: 4, filledQty: 4 }]);
    expect(await openEntries(db)).toEqual([]);
    expect(await leftovers(db)).toEqual([{ symbol: "TEST", quantity: expect.closeTo(0.5) }]);
  });
  it("a reverse split can leave no whole share at all", async () => {
    await bought(db); const m = holdingIt(4);
    m.at(200); m.broker.split("TEST", TEN_BACK);
    await m.run(db); await m.passes(3);
    expect([await openEntries(db), await sales()]).toEqual([[], []]);
    expect(await leftovers(db)).toEqual([{ symbol: "TEST", quantity: expect.closeTo(0.4) }]);
  });
  it("without a split there are none", async () => {
    await bought(db); expect(await leftovers(db)).toEqual([]);
  });
});

describe("the words on Positions", () => {
  const found = (num: number, den: number, foundAt: string) => db.stockSplit.create({ data: { symbol: "TEST", num, den, foundAt: new Date(foundAt), proof: "prices" } });
  it("say what each split did, in market time", async () => {
    await bought(db, { quantity: 2, startedAt: new Date("2026-12-01T17:30:00Z") });
    await found(5, 1, "2026-11-20T15:00:00Z"); // before it was bought
    await found(2, 1, "2026-12-24T03:00:00Z"); await found(1, 4, "2027-01-04T15:00:00Z");
    const [open] = await openEntries(db);
    expect(splitLines(open)).toEqual([
      "Split 2-for-1 on Dec 23: 2 shares became 4, and the stop moved from $19.00 to $9.50.",
      "Split 1-for-4 on Jan 4: 4 shares became 1, and the stop moved from $9.50 to $38.00.",
    ]);
  });
  it("count only what hadn't been sold by then", async () => {
    const entry = await bought(db, { quantity: 5 });
    const row = { symbol: "TEST", side: "sell", entryId: entry.id, reason: "stop", limitCents: 2000, stopCents: 1900, targetCents: 2150, switchId: 0, status: "filled", cancelAfter: NOW, finishedAt: NOW };
    await db.order.create({ data: { ...row, key: "s", attempt: 1, quantity: 4, filledQty: 4, startedAt: new Date("2027-01-02T15:00:00Z") } });
    await found(3, 1, "2027-01-04T15:00:00Z");
    const [open] = await openEntries(db);
    expect(open.remaining).toBe(3);
    const line = "Split 3-for-1 on Jan 4: 1 share became 3, and the stop moved from $19.00 to $6.33.";
    expect(splitLines(open)).toEqual([line]);
    // A sale after the split doesn't change what the split did.
    await db.order.create({ data: { ...row, key: "s2", attempt: 2, quantity: 1, filledQty: 1, startedAt: NOW } });
    const [later] = await openEntries(db);
    expect([later.remaining, splitLines(later)]).toEqual([2, [line]]);
  });
});

describe("buys", () => {
  const pick = async () => { const p = await addPick(db); return db.suggestion.findUniqueOrThrow({ where: { id: p.id }, include: { run: true } }); };
  it("a pick from before a split can't be approved, and a newer one can", async () => {
    const p = await pick();
    expect((await checkApproval(db, p, [], CEILINGS, NOW)).ok).toBe(true);
    await db.stockSplit.create({ data: { symbol: "OTHER", num: 2, den: 1, foundAt: NOW, proof: "prices" } });
    expect((await checkApproval(db, p, [], CEILINGS, NOW)).ok).toBe(true);
    const split = await db.stockSplit.create({ data: { symbol: "TEST", num: 2, den: 1, foundAt: NOW, proof: "prices" } });
    expect(await checkApproval(db, p, [], CEILINGS, NOW)).toMatchObject({ ok: false, rule: "split", detail: OLD_SCALE });
    await db.stockSplit.update({ where: { id: split.id }, data: { foundAt: YESTERDAY } });
    expect((await checkApproval(db, p, [], CEILINGS, NOW)).ok).toBe(true);
  });
  it("one approved before a split isn't sent after it", async () => {
    const p = await pick(); await approveFast(db, p.id);
    await db.stockSplit.create({ data: { symbol: "TEST", num: 2, den: 1, foundAt: NOW, proof: "prices" } });
    const m = market();
    expect(await m.run(db)).toEqual([`approved order for suggestion ${p.id}: waiting (split)`]);
    expect(await db.order.count()).toBe(0);
  });
  it.each([
    ["shows a split", (f: Fresh) => ({ ...f, closes: f.closes.map((c) => ({ ...c, close: 10 })) }), "usually means a stock split"],
    ["changed oddly", (f: Fresh) => ({ ...f, closes: f.closes.map((c) => ({ ...c, close: 15.96 })) }), "usually means a stock split"],
    ["can't be compared", (f: Fresh) => ({ ...f, closes: [] }), "couldn't compare"],
  ])("isn't sent when the broker's price history %s", async (_, change, detail) => {
    const p = await pick(); await approveFast(db, p.id);
    const m = market();
    const broker = new Proxy(m.broker, { get: (t, k) => { const v = Reflect.get(t, k); return typeof v !== "function" ? v : k === "fresh" ? async (s: string) => change(await t.fresh(s)) : (v as (...x: never[]) => unknown).bind(t); } }) as OrderBroker;
    await m.run(db, broker);
    expect([m.broker.placeCalls, await db.order.count()]).toEqual([0, 0]);
    expect(await db.riskEvent.findMany()).toMatchObject([{ rule: "split", detail: expect.stringContaining(detail) }]);
  });
  it("a split saved between the checks and the sending stops it", async () => {
    const p = await pick(); await approveFast(db, p.id);
    const m = market();
    const broker = new Proxy(m.broker, { get: (t, k) => { const v = Reflect.get(t, k); return typeof v !== "function" ? v : async (...a: unknown[]) => { if (k === "preview") await saveSplit(db, "TEST", TWO, "prices", await storedCloses(db, "TEST"), m.m.now); return (v as (...x: unknown[]) => unknown).apply(t, a); }; } }) as OrderBroker;
    await m.run(db, broker);
    expect([m.broker.placeCalls, await db.order.count()]).toEqual([0, 0]);
  });
});
