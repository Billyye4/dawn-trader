// What a crash can and can't do while a stock split is found, and what sales do
// around one, in any order. Apart from order-crash.test.ts so the two run side by side.

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { readKillSwitch } from "@/lib/kill-switch";
import { bought, Crash, dying, holding, market, priced, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addStock, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
const orThrow = (e: unknown) => { if (!(e instanceof Crash)) throw e; };

/** 4 shares Dawn bought last week at $20, with a stop at $19 and a target at $21.50. */
async function held() {
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db);
  await bought(db);
  const m = market();
  m.m.account.positions = [holding(4)];
  return m;
}
const stillOpen = (m: Awaited<ReturnType<typeof held>>) => m.broker.book.filter((o) => o.state === "queued" || o.state === "partially_filled").length;

describe("a crash while a split is found", () => {
  it.each([["before", 10], ["after", 10], ["before", 9], ["after", 9]] as const)("%s any call, then a restart, saves it once and judges the price on the new scale ($%d)", async (when, price) => {
    let at = 1;
    for (; ; at++) {
      const m = await held();
      m.m.quote = priced(price); // $9 is under the new stop of $9.50, $10 isn't
      m.broker.split("TEST", { num: 2, den: 1 });
      const doomed = dying(db, m.broker, at, when);
      await m.run(doomed.db, doomed.broker).catch(orThrow);
      m.m.timer.at = null;
      for (let i = 0; i < 6; i++) { m.m.pass(30 * SECOND); await m.run(db); }
      const label = `call ${at}`;
      expect(await db.stockSplit.count(), label).toBe(1);
      expect((await db.bar.findMany({ where: { symbol: "TEST" } })).every((b) => b.close === 10 && b.volume === 2000), label).toBe(true);
      expect(await db.order.findMany({ where: { side: "sell" } }), label).toMatchObject(price === 10 ? [] : [{ reason: "stop", quantity: 8, filledQty: 8, stopCents: 950 }]);
      expect((await readKillSwitch(db)).on, label).toBe(false);
      if (!doomed.dead) break;
    }
    expect(at).toBeGreaterThan(20);
  }, 60_000);
});

describe("selling around splits, whatever happens", () => {
  const action = fc.oneof(
    { weight: 6, arbitrary: fc.record({ do: fc.constant("pass" as const), n: fc.integer({ min: 1, max: 400 }) }) },
    { weight: 3, arbitrary: fc.record({ do: fc.constant("price" as const), n: fc.constantFrom(0.5, 0.9, 0.96, 1, 1.05, 1.08, 1.2) }) }, // times the price it was bought at
    { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("crashBefore" as const, "crashAfter" as const), n: fc.integer({ min: 1, max: 60 }) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("race" as const, "late" as const), n: fc.constant(0) }) },
  );
  const ratio = fc.constantFrom({ num: 2, den: 1 }, { num: 3, den: 1 }, { num: 3, den: 2 }, { num: 1, den: 2 }, { num: 21, den: 20 });
  const shows = fc.constantFrom({}, {}, { prices: false }, { shares: false });

  it("never sells for a split alone, never more than the account holds, and saves each split once", async () => {
    let sold = 0, found = 0;
    await fc.assert(fc.asyncProperty(ratio, shows, fc.integer({ min: 0, max: 5 }), fc.array(action, { minLength: 5, maxLength: 14 }), async (by, late, when, actions) => {
      const m = await held();
      await db.portfolioSnapshot.create({ data: { ts: new Date("2027-01-04T20:00:00Z"), accountValue: 1000, cash: 500, buyingPower: 500, positions: { create: { symbol: "TEST", quantity: 4, marketValue: 80 } } } });
      let level = 1, split = false;
      const quote = () => { m.m.quote = priced(Math.round(2000 * level * (split ? by.den / by.num : 1)) / 100); };
      quote();
      for (const [i, a] of actions.entries()) {
        // Only between orders: a real split happens overnight.
        if (i >= when && !split && (await db.order.count({ where: { finishedAt: null } })) === 0) { split = true; m.broker.split("TEST", by, late); quote(); }
        const before = m.broker.placeCalls;
        const hit = level <= 0.95 || level >= 1.075;
        m.m.pass((a.do === "pass" ? a.n : 1) * SECOND);
        if (a.do === "pass") await m.run(db);
        if (a.do === "price") { level = a.n; quote(); }
        if (a.do === "late") m.broker.catchUp();
        if (a.do === "race") await Promise.all([m.run(db), m.run(db)]);
        if (a.do === "crashBefore" || a.do === "crashAfter") {
          const d = dying(db, m.broker, a.n, a.do === "crashBefore" ? "before" : "after");
          await m.run(d.db, d.broker).catch(orThrow);
          m.m.timer.at = null;
        }
        // A price between the levels never sells, on either scale. The pretend broker itself throws on selling more than it holds.
        if (!hit) expect(m.broker.placeCalls).toBe(before);
        expect(await db.stockSplit.count()).toBeLessThanOrEqual(split ? 1 : 0);
        expect((await db.portfolioSnapshot.count())).toBeGreaterThan(0);
        expect((await m.broker.fresh("TEST")).portfolio.positions.every((p) => p.quantity > 0)).toBe(true);
        expect(stillOpen(m)).toBeLessThanOrEqual(1);
      }
      if (m.broker.book.length > 0) sold++;
      if ((await db.stockSplit.count()) > 0) found++;
    }), { numRuns: 80, seed: 20261224 });
    expect(sold).toBeGreaterThan(20);
    expect(found).toBeGreaterThan(20);
  }, 60_000);
});
