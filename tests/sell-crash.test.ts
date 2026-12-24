// What a crash can and can't do to a sale, and what sales do in any order. No
// shares may ever be sold twice. Apart from order-crash.test.ts, which does the
// same for buys, so the two run side by side.

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { settleNotSent } from "@/lib/execution/track";
import { haltEverything, readKillSwitch, turnOn } from "@/lib/kill-switch";
import { bought, Crash, dying, holding, market, priced, SECOND } from "./helpers/broker";
import { setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";
import { addAccount, addStock, NOW, PIN, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
const orThrow = (e: unknown) => { if (!(e instanceof Crash)) throw e; };

/** A stock Dawn bought last week, now under its stop; or one it has held past day 20, between its levels. */
async function toSell(why: "stop" | "time" = "stop") {
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db);
  await bought(db, why === "time" ? { startedAt: new Date("2026-12-01T17:30:00Z") } : {});
  const m = market();
  m.m.quote = priced(why === "time" ? 20.8 : 18.95);
  m.m.account.positions = [holding(4)];
  return m;
}
type Market = Awaited<ReturnType<typeof toSell>>;
const soldShares = (m: Market) => m.broker.book.reduce((n, o) => n + o.filledQuantity, 0);
const stillOpen = (m: Market) => m.broker.book.filter((o) => o.state === "queued" || o.state === "partially_filled").length;

describe("a crash while selling", () => {
  it.each([["before", "stop"], ["after", "stop"], ["before", "time"], ["after", "time"]] as const)("%s any call, then a restart, never sells the shares twice (%s)", async (when, why) => {
    let at = 1;
    let lost = 0;
    for (; ; at++) {
      const m = await toSell(why);
      const doomed = dying(db, m.broker, at, when);
      await m.run(doomed.db, doomed.broker).catch(orThrow);
      m.m.timer.at = null; // what was only in memory is lost
      for (let i = 0; i < 6; i++) { m.m.pass(30 * SECOND); await m.run(db); }
      const label = `call ${at}`;
      expect(m.broker.placeCalls, label).toBeLessThanOrEqual(1);
      const [sale, ...more] = await db.order.findMany({ where: { side: "sell" } });
      expect(more, label).toEqual([]);
      if (m.broker.book.length === 1) expect(sale, label).toMatchObject({ status: "filled", filledQty: 4, reason: why });
      else {
        // Written down but never sent. Dawn can't know that, so it waits for you.
        expect(sale, label).toMatchObject({ status: "unknown" });
        expect((await readKillSwitch(db)).on, label).toBe(true);
        lost++;
      }
      if (!doomed.dead) break;
    }
    expect(at).toBeGreaterThan(25); // it really did try every call
    expect(lost).toBeGreaterThan(0);
  }, 60_000);

  it.each(["before", "after"] as const)("%s any call while a part-filled sale is cancelled and priced again, still sells exactly 4", async (when) => {
    let at = 1;
    for (; ; at++) {
      const m = await toSell();
      m.m.behave = () => (m.broker.book.length === 0 ? { fills: [0, 1] } : {});
      await m.run(db); m.m.pass(30 * SECOND); await m.run(db);
      m.m.pass(30 * SECOND); // 1 of 4 is filled at the next look, and it's time to cancel
      const doomed = dying(db, m.broker, at, when);
      await m.run(doomed.db, doomed.broker).catch(orThrow);
      m.m.timer.at = null;
      for (let i = 0; i < 6; i++) { m.m.pass(30 * SECOND); await m.run(db); expect(stillOpen(m), `call ${at}`).toBeLessThanOrEqual(1); }
      const label = `call ${at}`;
      const unknown = await db.order.count({ where: { status: "unknown" } });
      expect(soldShares(m), label).toBe(unknown ? 1 : 4);
      if (!doomed.dead) break;
    }
    expect(at).toBeGreaterThan(40);
  }, 60_000);
});

describe("selling, whatever happens", () => {
  const behaviour: fc.Arbitrary<Behaviour> = fc.record({
    accept: fc.constantFrom("yes" as const, "yes" as const, "yes" as const, "no" as const),
    answer: fc.constantFrom("clear" as const, "clear" as const, "clear" as const, "lost" as const, "garbled" as const),
    fills: fc.constantFrom([99], [0], [0, 1], [1, 2, 99], [0, 0, 99]),
    cancel: fc.constantFrom("works" as const, "works" as const, "works" as const, "fails" as const, "ignored" as const),
  });
  const action = fc.oneof(
    { weight: 8, arbitrary: fc.record({ do: fc.constant("pass" as const), n: fc.integer({ min: 1, max: 120 }) }) },
    { weight: 3, arbitrary: fc.record({ do: fc.constant("price" as const), n: fc.constantFrom(1700, 1880, 1900, 1901, 2000, 2149, 2150, 2300) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("crashBefore" as const, "crashAfter" as const), n: fc.integer({ min: 1, max: 60 }) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constantFrom("kill" as const, "halt" as const, "off" as const, "race" as const, "answer" as const), n: fc.constant(0) }) },
  );

  it.each(["stop", "time"] as const)("never more than Dawn bought, never two at once, never without a reason, never while halted (%s)", async (why) => {
    let everything = 0;
    await fc.assert(fc.asyncProperty(fc.array(behaviour, { minLength: 1, maxLength: 4 }), fc.array(action, { minLength: 4, maxLength: 14 }), async (behaviours, actions) => {
      const m = await toSell(why);
      await setFirstPin(db, PIN, NOW);
      m.m.account.positions = [holding(10)]; // 6 of them aren't Dawn's
      // More shares than a sale is for can't fill.
      m.m.behave = (o) => {
        const b = behaviours[m.broker.book.length % behaviours.length];
        const quantity = (o as unknown as { quantity: number }).quantity;
        return { ...b, fills: b.fills!.map((f) => Math.min(f, quantity)) };
      };
      for (const a of actions) {
        const [halted, before, cents] = [(await readKillSwitch(db)).exitsHalted, m.broker.placeCalls, Math.round(m.m.quote.last * 100)];
        m.m.pass((a.do === "pass" ? a.n : 1) * SECOND);
        if (a.do === "pass") await m.run(db);
        if (a.do === "price") m.m.quote = priced(a.n / 100);
        if (a.do === "crashBefore" || a.do === "crashAfter") {
          const d = dying(db, m.broker, a.n, a.do === "crashBefore" ? "before" : "after");
          await m.run(d.db, d.broker).catch(orThrow);
          m.m.timer.at = null;
        }
        if (a.do === "race") await Promise.all([m.run(db), m.run(db)]);
        if (a.do === "kill") await turnOn(db, "you", m.m.now);
        if (a.do === "halt") await haltEverything(db, "you", m.m.now);
        if (a.do === "off") await db.killSwitchChange.create({ data: { at: m.m.now, on: false, source: "you" } });
        if (a.do === "answer") {
          // You only say it isn't there when it isn't.
          const lost = await db.order.findFirst({ where: { status: "unknown" } });
          if (lost && !m.broker.book.some((o) => o.key === lost.key)) await settleNotSent(db, lost.id, PIN, m.m.now);
        }

        expect(m.broker.placeCalls - before).toBeLessThanOrEqual(1);
        if (halted || (why === "stop" && cents > 1900 && cents < 2150)) expect(m.broker.placeCalls).toBe(before);
        expect(soldShares(m)).toBeLessThanOrEqual(4);
        expect(stillOpen(m)).toBeLessThanOrEqual(1);
        const rows = await db.order.findMany({ where: { side: "sell" } });
        expect(rows.reduce((n, o) => n + o.filledQty, 0)).toBeLessThanOrEqual(soldShares(m));
        expect(rows.filter((o) => o.finishedAt === null).length).toBeLessThanOrEqual(1);
        expect(new Set(m.broker.book.map((o) => o.key)).size).toBe(m.broker.book.length);
        expect(await db.brokerOrder.count({ where: { placedByDawn: false } })).toBe(0);
      }
      if (soldShares(m) === 4) everything++;
    }), { numRuns: 80, seed: 20261223 });
    expect(everything).toBeGreaterThan(20); // it wasn't only safe because nothing sold
  }, 60_000);
});
