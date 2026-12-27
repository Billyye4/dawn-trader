// What stops and sales do in any order, with crashes, lost answers and halts in
// between. Shares may never be sold twice, or offered twice, and Dawn may never
// think a stop is held when none is. Shared by stop-random.test.ts (the pretend
// broker) and stop-random-robinhood.test.ts (the same through Robinhood's code),
// so the two run side by side.

import fc from "fast-check";
import { afterAll, expect, it } from "vitest";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { openEntries } from "@/lib/execution/entries";
import { isHeld } from "@/lib/execution/stops";
import { settleNotSent } from "@/lib/execution/track";
import { haltEverything, readKillSwitch, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import type { OrderBroker } from "@/lib/execution/broker";
import { bought, Crash, dying, MINUTE, SECOND } from "./broker";
import { testDb } from "./db";
import { addAccount, addStock, NOW, PIN, reset } from "./picks";
import { isOpen, offers, stopMarket, type StopMarket } from "./stops";

const orThrow = (e: unknown) => { if (!(e instanceof Crash)) throw e; };
const TODAY = new Date(NOW.getTime() - 60 * MINUTE);

/** `through` puts something between Dawn and the pretend broker; what it counts has to happen too. */
export function stopsWhateverHappens(through: (m: StopMarket, tape: number[]) => { using: OrderBroker; seen?: () => Record<string, number> } = (m) => ({ using: m.broker })) {
  const { db, close } = testDb();
  afterAll(close);
  async function start(over: Parameters<typeof bought>[1] = {}) {
    await reset(db); await addStock(db, "TEST"); await addAccount(db); await bought(db, over);
    return stopMarket(db);
  }

  const behaviour: fc.Arbitrary<Behaviour> = fc.record({
    accept: fc.constantFrom("yes" as const, "yes" as const, "yes" as const, "yes" as const, "no" as const),
    answer: fc.constantFrom("clear" as const, "clear" as const, "clear" as const, "clear" as const, "lost" as const, "garbled" as const),
    fills: fc.constantFrom([99], [99], [0], [0, 1], [1, 2, 99], [0, 0, 99]),
    cancel: fc.constantFrom("works" as const, "works" as const, "works" as const, "fails" as const, "ignored" as const, "late" as const),
  });
  const action = fc.oneof(
    { weight: 8, arbitrary: fc.record({ do: fc.constant("pass" as const), n: fc.integer({ min: 1, max: 1200 }) }) },
    { weight: 4, arbitrary: fc.record({ do: fc.constant("price" as const), n: fc.constantFrom(1700, 1790, 1880, 1900, 1901, 2000, 2110, 2149, 2150, 2300) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("crashBefore" as const, "crashAfter" as const), n: fc.integer({ min: 1, max: 80 }) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("split" as const), n: fc.constant(0) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constantFrom("broker" as const, "drop" as const, "nextDay" as const, "kill" as const, "halt" as const, "off" as const, "race" as const, "answer" as const), n: fc.constant(0) }) },
  );

  it.each([["last week", undefined], ["today", TODAY]] as const)("never more than Dawn bought, never two offers, never a stop it only thinks it has (bought %s)", async (_, startedAt) => {
    const seen: Record<string, number> = { held: 0, none: 0, byStop: 0, bySale: 0, split: 0, heldAfterSplit: 0 };
    await fc.assert(fc.asyncProperty(fc.array(behaviour, { minLength: 1, maxLength: 5 }), fc.array(action, { minLength: 5, maxLength: 16 }), fc.array(fc.nat(99), { minLength: 20, maxLength: 20 }), async (behaviours, actions, tape) => {
      const m = await start(startedAt ? { startedAt } : {});
      const { using, seen: more } = through(m, tape);
      await setFirstPin(db, PIN, NOW);
      m.m.account.positions = [{ ...m.m.account.positions[0], quantity: 10 }]; // 6 of them aren't Dawn's
      m.m.behave = (o) => { const b = behaviours[m.broker.book.length % behaviours.length]; return { ...b, fills: b.fills!.map((f) => Math.min(f, o.quantity)) }; };
      // After a 2-for-1 split, prices halve, and whatever was ordered before it counts double.
      let splitAt: number | null = null;
      const scale = (i: number) => (splitAt !== null && i < splitAt ? 2 : 1);
      const all = () => (splitAt === null ? 4 : 8);
      const soldNow = () => m.broker.book.reduce((n, o, i) => n + o.filledQuantity * scale(i), 0);
      const offered = () => m.broker.book.reduce((n, o, i) => n + (isOpen(o) ? ((o.quantity as number) - o.filledQuantity) * scale(i) : 0), 0);
      for (const a of actions) {
        const [halted, before] = [(await readKillSwitch(db)).exitsHalted, m.broker.placeCalls];
        let whole = false;
        m.m.pass((a.do === "pass" ? a.n : 1) * SECOND);
        if (a.do === "pass") { await m.run(db, using); whole = true; }
        if (a.do === "price") m.at(a.n / 100 / (splitAt === null ? 1 : 2));
        if (a.do === "split" && splitAt === null) { splitAt = m.broker.book.length; m.broker.split("TEST", { num: 2, den: 1 }); m.at(m.m.quote.last / 2); seen.split++; }
        if (a.do === "broker") await m.broker.work();
        if (a.do === "drop") m.broker.dropStops("TEST");
        if (a.do === "nextDay") m.m.now = new Date("2027-01-06T14:30:00Z") > m.m.now ? new Date("2027-01-06T14:30:00Z") : m.m.now;
        if (a.do === "crashBefore" || a.do === "crashAfter") {
          const d = dying(db, using, a.n, a.do === "crashBefore" ? "before" : "after");
          await m.run(d.db, d.broker).catch(orThrow);
          m.m.timer.at = null; m.m.timer.stops = undefined;
        }
        if (a.do === "race") await Promise.all([m.run(db, using), m.run(db, using)]);
        if (a.do === "kill") await turnOn(db, "you", m.m.now);
        if (a.do === "halt") await haltEverything(db, "you", m.m.now);
        if (a.do === "off") await db.killSwitchChange.create({ data: { at: m.m.now, on: false, source: "you" } });
        if (a.do === "answer") {
          const lost = await db.order.findFirst({ where: { status: "unknown" } });
          if (lost && !m.broker.book.some((o) => o.key === lost.key)) await settleNotSent(db, lost.id, PIN, m.m.now); // you only say it isn't there when it isn't
        }

        if (halted) expect(m.broker.placeCalls).toBe(before);
        expect(soldNow()).toBeLessThanOrEqual(all());
        // What's sold and what's on offer never go over it together either.
        expect(soldNow() + offered()).toBeLessThanOrEqual(all());
        expect(offers(m).length).toBeLessThanOrEqual(1);
        expect(await db.order.count({ where: { side: "sell", finishedAt: null } })).toBeLessThanOrEqual(1);
        expect(await db.brokerOrder.count({ where: { placedByDawn: false } })).toBe(0);
        // Right after a fresh look, either the broker holds the stop, or Dawn doesn't say it does.
        const [open] = await openEntries(db);
        if (whole && open && m.m.timer.at === m.m.now.getTime()) {
          if (isHeld(open.stop)) { expect(offers(m)).toMatchObject([{ brokerId: open.stop.brokerId }]); seen.held++; if (splitAt !== null) seen.heldAfterSplit++; }
          else { expect(open.check?.rule ?? open.check?.dueSince ?? open.sales.some((s) => !s.finishedAt), "it says why").toBeTruthy(); expect(open.check?.rule).not.toBe("crossed"); seen.none++; }
        }
      }
      if (soldNow() === all()) seen[m.broker.book.find((o) => o.filledQuantity > 0)!.stopCents === null ? "bySale" : "byStop"]++;
      for (const [what, n] of Object.entries(more?.() ?? {})) seen[what] = (seen[what] ?? 0) + n;
    }), { numRuns: 120, seed: 20261226 });
    // It wasn't only safe because nothing happened.
    for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(1);
  }, process.env.CI ? 300_000 : 90_000);
}
