// What a crash can and can't do around a stop at the broker: shares may never be
// sold twice, or offered twice.

import { afterAll, describe, expect, it } from "vitest";
import { readKillSwitch } from "@/lib/kill-switch";
import { bought, Crash, dying, MINUTE, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addStock, NOW, reset } from "./helpers/picks";
import { offers, sold, stopMarket, type StopMarket } from "./helpers/stops";

const { db, close } = testDb();
afterAll(close);
const orThrow = (e: unknown) => { if (!(e instanceof Crash)) throw e; };
const TODAY = new Date(NOW.getTime() - 60 * MINUTE);

async function start(over: Parameters<typeof bought>[1] = {}) {
  await reset(db); await addStock(db, "TEST"); await addAccount(db); await bought(db, over);
  return stopMarket(db);
}
/** Dawn dies at every call of a pass in turn. After a restart, `then` says what must be true. */
async function everyCall(prepare: () => Promise<StopMarket>, when: "before" | "after", then: (m: StopMarket, label: string) => Promise<void>) {
  let [at, lost] = [1, 0];
  for (; ; at++) {
    const m = await prepare();
    const doomed = dying(db, m.broker, at, when);
    await m.run(doomed.db, doomed.broker).catch(orThrow);
    m.m.timer.at = null; m.m.timer.stops = undefined; // what was only in memory is lost
    for (let i = 0; i < 6; i++) { m.m.pass(30 * SECOND); await m.run(db); expect(offers(m).length, `call ${at}`).toBeLessThanOrEqual(1); }
    if ((await db.order.count({ where: { status: "unknown" } })) > 0) {
      // Written down but never sent. Dawn can't know that, so it waits for you and sells nothing.
      lost++;
      expect((await readKillSwitch(db)).on, `call ${at}`).toBe(true);
      expect(offers(m), `call ${at}`).toEqual([]);
    } else await then(m, `call ${at}`);
    if (!doomed.dead) break;
  }
  return { at, lost };
}

describe("a crash", () => {
  it.each(["before", "after"] as const)("%s any call while a stop is placed: exactly one is held", async (when) => {
    const { at, lost } = await everyCall(() => start(), when, async (m, label) => {
      expect(offers(m), label).toMatchObject([{ stopCents: 1900, quantity: 4 }]);
      expect(m.broker.placeCalls, label).toBe(1);
    });
    expect(at).toBeGreaterThan(25);
    expect(lost).toBeGreaterThan(0);
  }, 60_000);

  it.each(["before", "after"] as const)("%s any call while a stop moves to the next day's level: exactly one is held, at the new level", async (when) => {
    const { at } = await everyCall(async () => {
      const m = await start({ startedAt: TODAY });
      await m.run(db); m.m.now = new Date("2027-01-06T14:30:00Z");
      return m;
    }, when, async (m, label) => {
      expect(offers(m), label).toMatchObject([{ stopCents: 1900, quantity: 4 }]);
      expect(sold(m), label).toBe(0);
    });
    expect(at).toBeGreaterThan(40);
  }, 60_000);

  it.each(["before", "after"] as const)("%s any call while a stop makes way for a sale at the target: exactly 4 sold", async (when) => {
    const { at } = await everyCall(async () => {
      const m = await start();
      await m.run(db); m.at(21.6); m.m.pass(15 * MINUTE);
      return m;
    }, when, async (m, label) => { expect(sold(m), label).toBe(4); expect(offers(m), label).toEqual([]); });
    expect(at).toBeGreaterThan(50);
  }, 60_000);
});
