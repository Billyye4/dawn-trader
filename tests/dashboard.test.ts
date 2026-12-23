import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dailyCandles, watchlistRows } from "@/lib/dashboard/markets";
import {
  accountSummary,
  etStartOfDay,
  etStartOfMonth,
  groupActivity,
  health,
  latestPositions,
  thin,
} from "@/lib/dashboard/today";
import { unexpectedOrders } from "@/lib/dashboard/orders";
import { loadInbox } from "@/lib/approvals/inbox";
import { checkApproval } from "@/lib/approvals/check";
import { approve, openApprovals } from "@/lib/approvals/store";
import { demoBehaviour } from "@/lib/demo/agent-seed";
import { orderPass } from "@/lib/execution/loop";
import { makeOrderBroker } from "@/lib/execution/make-broker";
import { setFirstPin } from "@/lib/security/pin";
import { DEMO_SYMBOLS, seedDemo } from "@/lib/demo/seed";
import { ago, etWhen, signedMoney, signedPercent } from "@/lib/format";
import { sessionLabel } from "@/lib/market-session";
import { readKillSwitch } from "@/lib/kill-switch";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2026-12-04T19:00:00Z"); // Friday 2 PM ET
const at = (iso: string) => new Date(iso);

beforeEach(async () => {
  await db.position.deleteMany();
  await db.portfolioSnapshot.deleteMany();
  await db.ingestRun.deleteMany();
  await db.maintenanceRun.deleteMany();
  await db.bar.deleteMany();
  await db.quote.deleteMany();
  await db.symbol.deleteMany();
});

describe("formatting", () => {
  it("signs gains and losses with + and the real minus sign", () => {
    expect(signedMoney(12.4)).toBe("+$12.40");
    expect(signedMoney(-3.1)).toBe("−$3.10");
    expect(signedMoney(0.001)).toBe("$0.00");
    expect(signedPercent(0.006)).toBe("+0.60%");
    expect(signedPercent(-0.0123, 1)).toBe("−1.2%");
  });

  it("says how long ago, and when in ET", () => {
    expect(ago(at("2026-12-04T18:56:00Z"), NOW)).toBe("4 min ago");
    expect(ago(at("2026-12-04T16:00:00Z"), NOW)).toBe("3 h ago");
    expect(etWhen(at("2026-12-04T14:14:00Z"), NOW)).toBe("9:14 AM");
    expect(etWhen(at("2026-12-03T21:30:00Z"), NOW)).toBe("Yesterday 4:30 PM");
  });
});

describe("session pill", () => {
  it("follows regular hours, ET", () => {
    expect(sessionLabel(NOW)).toEqual({ open: true, text: "Regular hours · until 4:00 PM ET" });
    expect(sessionLabel(at("2026-12-04T13:00:00Z")).text).toMatch(/^Before the open/); // 8 AM ET
    expect(sessionLabel(at("2026-12-03T22:00:00Z")).text).toMatch(/^After the close · opens tomorrow/); // Thu 5 PM
    expect(sessionLabel(at("2026-12-04T22:00:00Z")).text).toMatch(/^Weekend/); // Fri 5 PM
    expect(sessionLabel(at("2026-12-06T15:00:00Z")).text).toMatch(/^Weekend/); // Sunday
  });
});

describe("ET day and month starts", () => {
  it("handle the UTC offset", () => {
    expect(etStartOfDay(at("2026-12-05T03:00:00Z")).toISOString()).toBe("2026-12-04T05:00:00.000Z"); // 10 PM ET on the 4th
    expect(etStartOfMonth(NOW).toISOString()).toBe("2026-12-01T05:00:00.000Z");
  });

  it("thins long series to a fixed count, keeping both ends", () => {
    const out = thin([...Array(1000).keys()], 5);
    expect(out).toEqual([0, 250, 500, 749, 999]);
    expect(thin([1, 2], 5)).toEqual([1, 2]);
  });
});

describe("account summary", () => {
  it("is empty before the first snapshot", async () => {
    expect(await accountSummary(db, NOW)).toBeNull();
    expect(await latestPositions(db, NOW)).toBeNull();
  });

  it("measures today's change from the last snapshot before today (ET)", async () => {
    const snap = (ts: string, value: number) =>
      db.portfolioSnapshot.create({ data: { ts: at(ts), accountValue: value, cash: 100, buyingPower: 100 } });
    await snap("2026-12-03T21:00:00Z", 10_000); // Thu 4 PM ET
    await snap("2026-12-04T04:30:00Z", 10_050); // Thu 11:30 PM ET, still yesterday
    await snap("2026-12-04T15:00:00Z", 10_100);
    await snap("2026-12-04T18:00:00Z", 10_150.5);
    await snap("2026-12-04T20:00:00Z", 99_999); // after NOW: ignored
    const s = await accountSummary(db, NOW);
    expect(s?.value).toBe(10_150.5);
    expect(s?.change?.amount).toBeCloseTo(100.5);
    expect(s?.change?.fraction).toBeCloseTo(100.5 / 10_050);
    expect(s?.history.map((p) => p.value)).toEqual([10_000, 10_050, 10_100, 10_150.5]);
  });

  it("values positions and leaves P/L blank while the cost is unknown", async () => {
    await db.portfolioSnapshot.create({
      data: {
        ts: at("2026-12-04T18:00:00Z"),
        accountValue: 2_000,
        cash: 500,
        buyingPower: 500,
        positions: {
          create: [
            { symbol: "SPY", quantity: 2, avgCost: 500, marketValue: 1_100 },
            { symbol: "QQQ", quantity: 1, avgCost: null, marketValue: 400 },
          ],
        },
      },
    });
    const view = await latestPositions(db, NOW);
    expect(view?.positions.map((p) => [p.symbol, p.price, p.pnl, p.pnlFraction])).toEqual([
      ["SPY", 550, 100, 0.1],
      ["QQQ", 400, null, null],
    ]);
  });
});

describe("activity", () => {
  const run = (kind: string, status: string, iso: string, extra: object = {}) => ({
    kind,
    status,
    startedAt: at(iso),
    detail: null,
    written: 1,
    rejected: 0,
    costUsd: 0.003,
    ...extra,
  });

  it("groups back-to-back successes and keeps every failure on its own row", () => {
    const items = groupActivity(
      [
        run("quotes", "ok", "2026-12-04T18:55:00Z"),
        run("quotes", "ok", "2026-12-04T18:50:00Z"),
        run("quotes", "failed", "2026-12-04T18:45:00Z", { detail: "timed out" }),
        run("quotes", "failed", "2026-12-04T18:40:00Z", { detail: "timed out" }),
        run("quotes", "ok", "2026-12-04T18:35:00Z"),
        run("backup", "ok", "2026-12-04T06:10:00Z", { written: undefined, costUsd: undefined }),
      ],
      10,
    );
    expect(items.map((i) => [i.title, i.count])).toEqual([
      ["Quotes refreshed 2 times", 2],
      ["Quotes refresh failed", 1],
      ["Quotes refresh failed", 1],
      ["Quotes refreshed", 1],
      ["Backup saved", 1],
    ]);
    expect(items[0].detail).toBe("2 quotes saved");
    expect(items[0].costUsd).toBeCloseTo(0.006);
    expect(items[1].detail).toBe("timed out");
    expect(items[3].detail).toBe("1 quote saved");
    expect(groupActivity([run("bars", "partial", "2026-12-04T18:00:00Z", { rejected: 2 })], 5)[0].detail).toBe(
      "1 bar saved, 2 rejected",
    );
  });

  it("names the past-earnings fetch and check apart from the weekday calendar", () => {
    const items = groupActivity(
      [
        run("earnings-check", "ok", "2026-12-04T12:33:00Z", { written: 0 }),
        run("earnings-history", "ok", "2026-12-04T12:32:00Z", { written: 1 }),
        run("earnings-check", "failed", "2026-12-04T12:31:00Z", { detail: "timed out" }),
      ],
      5,
    );
    expect(items.map((i) => [i.title, i.detail])).toEqual([
      ["Earnings history check finished", null],
      ["Past earnings refreshed", "1 report saved"],
      ["Earnings history check refresh failed", "timed out"],
    ]);
  });

  it("names the weekday earnings calendar fetch, and its failures", () => {
    const items = groupActivity(
      [
        run("earnings", "ok", "2026-12-04T12:31:00Z", { written: 3 }),
        run("earnings", "failed", "2026-12-03T12:31:00Z", { detail: "get_earnings_calendar: not JSON" }),
      ],
      5,
    );
    expect(items.map((i) => [i.kind, i.title, i.detail])).toEqual([
      ["earnings", "Earnings calendar refreshed", "3 report dates saved"],
      ["earnings", "Earnings calendar refresh failed", "get_earnings_calendar: not JSON"],
    ]);
  });
});

describe("health", () => {
  it("flags everything before the worker has run", async () => {
    const h = await health(db, NOW);
    expect(h.ok).toBe(false);
    expect(h.checks.map((c) => c.name)).toEqual(["Prices", "Broker", "Orders", "Backup", "Restore check"]);
    expect(h.spend).toEqual({ monthUsd: 0, runs: 0 });
  });

  it("is normal with fresh quotes, a recent backup, and a passed restore check", async () => {
    await db.ingestRun.create({ data: { kind: "quotes", provider: "robinhood", startedAt: at("2026-12-04T18:55:00Z"), status: "ok", costUsd: 0.003 } });
    await db.ingestRun.create({ data: { kind: "bars", provider: "robinhood", startedAt: at("2026-11-28T21:30:00Z"), status: "ok", costUsd: 0.5 } }); // last month
    await db.maintenanceRun.create({ data: { kind: "backup", startedAt: at("2026-12-04T06:10:00Z"), status: "ok" } });
    await db.maintenanceRun.create({ data: { kind: "verify", startedAt: at("2026-12-01T06:10:00Z"), status: "ok" } });
    const h = await health(db, NOW);
    expect(h.checks.filter((c) => !c.ok)).toEqual([]);
    expect(h.ok).toBe(true);
    expect(h.checks[1].text).toBe("Connected through the Claude CLI.");
    expect(h.spend.monthUsd).toBeCloseTo(0.003);
    expect(h.spend.runs).toBe(1);
  });

  it("names the problem: stale quotes, a failed broker call, a failed restore", async () => {
    await db.ingestRun.create({ data: { kind: "quotes", provider: "robinhood", startedAt: at("2026-12-04T14:00:00Z"), status: "ok" } });
    await db.ingestRun.create({ data: { kind: "portfolio", provider: "robinhood", startedAt: at("2026-12-04T18:50:00Z"), status: "failed", detail: "CLI timed out" } });
    await db.maintenanceRun.create({ data: { kind: "verify", startedAt: at("2026-12-03T06:10:00Z"), status: "failed", detail: "integrity check failed" } });
    const byName = Object.fromEntries((await health(db, NOW)).checks.map((c) => [c.name, c]));
    expect(byName.Prices).toMatchObject({ ok: false, text: "Quotes are old. Is the worker running?" });
    expect(byName.Broker).toMatchObject({ ok: false, text: "CLI timed out" });
    expect(byName["Restore check"]).toMatchObject({ ok: false, text: "integrity check failed" });
  });
});

describe("markets", () => {
  it("prices from the latest quote, or the last two bars without one", async () => {
    await db.symbol.createMany({ data: [{ symbol: "SPY" }, { symbol: "QQQ" }, { symbol: "OLD", onWatchlist: false }] });
    const bar = (symbol: string, day: string, close: number) => ({
      symbol, interval: "day", ts: at(`${day}T00:00:00Z`), open: close, high: close, low: close, close, volume: 1, fetchedAt: NOW,
    });
    await db.bar.createMany({ data: [bar("SPY", "2026-12-02", 600), bar("SPY", "2026-12-03", 606), bar("QQQ", "2026-12-02", 500), bar("QQQ", "2026-12-03", 490)] });
    await db.quote.create({ data: { symbol: "SPY", ts: at("2026-12-04T18:59:00Z"), last: 612, previousClose: 606, fetchedAt: NOW } });

    const rows = await watchlistRows(db, NOW);
    expect(rows.map((r) => r.symbol)).toEqual(["QQQ", "SPY"]);
    const [qqq, spy] = rows;
    expect(spy).toMatchObject({ price: 612, closes: [600, 606], bars: 2 });
    expect(spy.change?.fraction).toBeCloseTo(6 / 606);
    expect(qqq).toMatchObject({ price: 490 });
    expect(qqq.change?.amount).toBe(-10);
    expect((await dailyCandles(db, "SPY", NOW)).map((c) => c.time)).toEqual(["2026-12-02", "2026-12-03"]);
  });
});

describe("demo seed", () => {
  // Writes about 6,300 rows through the real ingest code: about 4 s here, longer
  // on CI runners, so it gets more than Vitest's 5 s default.
  it("fills every screen with made-up symbols through the real ingest code", { timeout: 30_000 }, async () => {
    const { bars, snapshots } = await seedDemo(db, NOW);
    expect(bars).toBeGreaterThan(4000);
    expect(snapshots).toBeGreaterThan(40);
    for (const { symbol } of DEMO_SYMBOLS) expect(symbol).toMatch(/^[A-Z]{6}$/); // longer than any US ticker
    const view = await latestPositions(db, NOW);
    expect(view?.positions.length).toBe(3);
    const invested = view!.positions.reduce((n, p) => n + p.marketValue, 0);
    expect(view!.accountValue).toBeCloseTo(view!.cash + invested, 2);
    const h = await health(db, NOW);
    expect(h.checks.find((c) => c.name === "Broker")?.text).toMatch(/^Generated prices/);
    expect(await db.ingestRun.count({ where: { status: { not: "ok" } } })).toBe(0);
    // One made-up order Dawn didn't place, so the demo shows the alert, and the
    // approvals setting reads as on.
    const orders = await unexpectedOrders(db);
    expect(orders.total).toBe(1);
    expect(orders.orders[0]).toMatchObject({ symbol: "KESTRL", side: "buy", quantity: 4 });
    // It turned the kill switch on, as a real one would.
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order" });
    expect(DEMO_SYMBOLS.map((s) => s.symbol)).toContain(orders.orders[0].symbol);
    expect(h.checks.find((c) => c.name === "Orders")).toMatchObject({ ok: false, text: expect.stringContaining("trade approvals are on") });
    // One research pick waits for a practice answer; the two gated samples wait behind the kill switch,
    // and can be approved once that's off.
    const ceilings = { maxOrderCents: 10_000, maxDailyOrderCents: 30_000 };
    const states = async () => (await loadInbox(db, ceilings, NOW)).slice(0, 3).map((i) => i.state).sort();
    expect(await states()).toEqual(["blocked", "blocked", "practice"]);
    await db.brokerOrder.updateMany({ data: { acknowledgedAt: NOW } }); // or the order loop turns it straight back on
    await db.killSwitchChange.create({ data: { at: NOW, on: false, source: "you" } });
    expect(await states()).toEqual(["practice", "waiting", "waiting"]);

    // Both can be approved. The pretend broker fills one in two steps and never fills the other, which is cancelled after 2 minutes.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      await setFirstPin(db, "482916", NOW);
      for (const { pick } of (await loadInbox(db, ceilings, NOW)).filter((i) => i.state === "waiting")) {
        const check = await checkApproval(db, pick, await openApprovals(db, NOW), ceilings, NOW);
        if (!check.ok) throw new Error(check.detail);
        expect((await approve(db, pick.id, check.order, "482916", ceilings, NOW, true)).ok).toBe(true);
      }
      const demo = { DATABASE_URL: "file:./data/demo.db" };
      const broker = makeOrderBroker(db, demo, await demoBehaviour(db, demo))!;
      const seen: string[][] = [];
      const timer = { at: null };
      for (let s = 0; s <= 125; s += 5) {
        vi.setSystemTime(new Date(NOW.getTime() + s * 1000));
        await orderPass(db, broker, { clock: () => new Date(), ceilings, anyTime: true }, new Map(), timer);
        seen.push((await db.order.findMany({ where: { suggestionId: { not: null } }, orderBy: { symbol: "asc" } })).map((o) => `${o.symbol} ${o.status} ${o.filledQty}`));
      }
      expect(seen[0]).toEqual(["GRANIT open 0", "YARROW open 0"]);
      expect(seen.some(([g]) => g === "GRANIT open 2")).toBe(true);
      expect(seen.at(-1)).toEqual([expect.stringMatching(/^GRANIT filled [34]$/), "YARROW cancelled 0"]);
      expect((await readKillSwitch(db)).on).toBe(false);
      expect((await latestPositions(db, new Date()))?.positions.map((p) => p.symbol)).toContain("GRANIT");
    } finally {
      vi.useRealTimers();
    }
  });
});
