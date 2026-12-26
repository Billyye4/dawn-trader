// The demo's exit monitor from start to finish: made-up prices reach a stop and
// a target, a stock held past day 20 is sold for that, one splits and is kept, and one bought today only dips.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { latestPositions } from "@/lib/dashboard/today";
import { demoBehaviour } from "@/lib/demo/agent-seed";
import { demoMarket } from "@/lib/demo/market";
import { seedDemo } from "@/lib/demo/seed";
import { openEntries } from "@/lib/execution/entries";
import { orderPass } from "@/lib/execution/loop";
import { makeOrderBroker } from "@/lib/execution/make-broker";
import { readKillSwitch } from "@/lib/kill-switch";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
const NOW = new Date("2026-12-04T19:00:00Z"); // Friday 2 PM ET
// Longer than the default: it writes about 6,300 rows through the real ingest code.
beforeAll(async () => { await seedDemo(db, NOW); }, 30_000);

describe("the demo's prices", () => {
  it("sells at a stop, at a target and after day 20, keeps the one that splits, and dips the one bought today without selling it", { timeout: 30_000 }, async () => {
    const demo = { DATABASE_URL: "file:./data/demo.db" };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      const pick = await db.suggestion.findFirstOrThrow({ where: { symbol: "GRANIT", source: "agent" }, orderBy: { id: "desc" } });
      const quote = await db.quote.findFirstOrThrow({ where: { symbol: "GRANIT" }, orderBy: { ts: "desc" } });
      const c = Math.round(quote.last * 100);
      await db.order.create({ data: { suggestionId: pick.id, key: "today", symbol: "GRANIT", side: "buy", quantity: 3, limitCents: c + 1, stopCents: Math.round(c * 0.96), targetCents: Math.round(c * 1.06), switchId: 0, status: "filled", filledQty: 3, avgFillPrice: quote.last, startedAt: NOW, cancelAfter: NOW, finishedAt: NOW } });
      const { id: snapshotId } = await db.portfolioSnapshot.findFirstOrThrow({ orderBy: { ts: "desc" } });
      await db.position.create({ data: { snapshotId, symbol: "GRANIT", quantity: 3, avgCost: quote.last, marketValue: quote.last * 3 } });
      const broker = makeOrderBroker(db, demo, await demoBehaviour(db, demo))!;
      const move = demoMarket(db, demo, NOW, (symbol, ratio) => broker.split(symbol, ratio));
      const timer = { at: null };
      for (let s = 5; s <= 300; s += 5) {
        const now = new Date(NOW.getTime() + s * 1000);
        vi.setSystemTime(now);
        await move(now);
        await orderPass(db, broker, { clock: () => new Date(), ceilings: null, anyTime: true, heldEveryMs: 60_000 }, new Map(), timer);
        // The kill switch is on in the demo, which doesn't stop a sale.
        expect((await readKillSwitch(db)).on).toBe(true);
      }
      const sales = await db.order.findMany({ where: { side: "sell" }, orderBy: [{ symbol: "asc" }, { id: "asc" }] });
      expect(sales.map((o) => `${o.symbol} ${o.reason} ${o.attempt} ${o.status} ${o.filledQty}`)).toEqual([
        "AURORA stop 1 filled 12", // by the broker, without Dawn
        "GRANIT stop 1 open 0", // at the severe level, because it was bought today
        "HALCYN stop 1 cancelled 0", "HALCYN stop 2 open 0", // ended by the split, and placed again on the new scale
        "LANTRN stop 1 cancelled 0", "LANTRN target 1 cancelled 0", "LANTRN target 2 filled 6", // cancelled before the shares were sold at the target
        "MERIDN time 1 cancelled 0", "MERIDN time 2 filled 2",
      ]);
      const [split, left] = await openEntries(db);
      expect(split).toMatchObject({ entry: { symbol: "HALCYN", quantity: 3 }, remaining: 6, check: { rule: "crossed", dueSince: null }, splits: [{ num: 2, den: 1, proof: "prices" }] });
      expect(split.check!.lastCents!).toBeGreaterThan(split.stopCents);
      expect(split.check!.lastCents!).toBeLessThan(split.entry.stopCents); // the price that would have sold it
      expect(left).toMatchObject({ entry: { symbol: "GRANIT" }, check: { rule: "sameDay", dueSince: null } });
      expect(left.check!.lastCents!).toBeLessThan(left.entry.stopCents);
      expect(left.stop!.limitCents).toBeLessThan(left.check!.lastCents!);
      expect(split.stop).toMatchObject({ quantity: 6, limitCents: split.stopCents });
      expect((await latestPositions(db, new Date()))?.positions.map((p) => p.symbol)).toEqual(["ZENITH", "HALCYN", "GRANIT"]); // ZENITH isn't Dawn's, so it stays
    } finally {
      vi.useRealTimers();
    }
  });

  it("never touches prices on a real database", async () => {
    const before = await db.quote.count();
    const move = demoMarket(db, { DATABASE_URL: "file:C:/somewhere/dawn.db" }, new Date(NOW.getTime() - 600_000), () => { throw new Error("told a real broker"); });
    await move(new Date(NOW.getTime() + 999_000));
    expect(await db.quote.count()).toBe(before);
  });
});
