import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { acknowledgeOrders, approvalsReading, placedBy, unexpectedOrders } from "@/lib/dashboard/orders";
import { health } from "@/lib/dashboard/today";
import { ingestPortfolio, recordOrders } from "@/lib/ingest/ingest";
import { portfolioSchema, type MarketDataProvider, type OrderInput, type PortfolioInput } from "@/lib/ingest/types";
import { testDb } from "./helpers/db";

// The unknown-order check: orders read with the portfolio, what counts as
// unexpected, marking them seen, and the approvals reading. All data is made up.

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2026-12-18T15:00:00Z");
const LATER = new Date("2026-12-18T15:15:00Z");

function order(over: Partial<OrderInput> = {}): OrderInput {
  return {
    brokerId: "ord-1",
    symbol: "AAA",
    side: "buy",
    quantity: 2,
    state: "queued",
    createdAt: new Date("2026-12-18T14:58:00Z"),
    placedAgent: "user",
    agentInitiated: false,
    ...over,
  };
}

function portfolio(over: Partial<PortfolioInput> = {}): PortfolioInput {
  return { ts: NOW, accountValue: 1000, cash: 400, buyingPower: 400, positions: [], ...over };
}

function provider(p: PortfolioInput): MarketDataProvider {
  return { name: "stub", getDailyBars: async () => [], getQuotes: async () => [], getPortfolio: async () => p };
}

beforeEach(async () => {
  await db.brokerOrder.deleteMany();
  await db.portfolioSnapshot.deleteMany();
  await db.ingestRun.deleteMany();
});

describe("order input", () => {
  it("accepts a portfolio without orders or the approvals setting", () => {
    expect(portfolioSchema.safeParse(portfolio()).success).toBe(true);
  });

  it("accepts dollar-amount orders with no share quantity", () => {
    expect(portfolioSchema.safeParse(portfolio({ orders: [order({ quantity: null })] })).success).toBe(true);
  });

  it.each([
    ["an unknown side", { side: "short" }],
    ["a lowercase symbol", { symbol: "aaa" }],
    ["a zero quantity", { quantity: 0 }],
    ["an empty id", { brokerId: "" }],
    ["an empty state", { state: "" }],
  ])("rejects %s", (_name, bad) => {
    expect(portfolioSchema.safeParse(portfolio({ orders: [order(bad as Partial<OrderInput>)] })).success).toBe(false);
  });
});

describe("recording orders", () => {
  it("counts new orders Dawn didn't place, once", async () => {
    expect(await recordOrders(db, [order(), order({ brokerId: "ord-2", side: "sell" })], NOW)).toBe(2);
    expect(await recordOrders(db, [order(), order({ brokerId: "ord-2", side: "sell" })], LATER)).toBe(0);
    expect(await db.brokerOrder.count()).toBe(2);
  });

  it("updates a known order's state and last-seen time but keeps when it was first seen", async () => {
    await recordOrders(db, [order()], NOW);
    await recordOrders(db, [order({ state: "filled" })], LATER);
    const row = await db.brokerOrder.findUniqueOrThrow({ where: { brokerId: "ord-1" } });
    expect(row).toMatchObject({ state: "filled", firstSeenAt: NOW, lastSeenAt: LATER, acknowledgedAt: null });
  });

  it("doesn't bring back an order you marked seen when it changes state", async () => {
    await recordOrders(db, [order()], NOW);
    const { id } = await db.brokerOrder.findUniqueOrThrow({ where: { brokerId: "ord-1" } });
    await acknowledgeOrders(db, [id], NOW);
    expect(await recordOrders(db, [order({ state: "filled" })], LATER)).toBe(0);
    expect((await unexpectedOrders(db)).total).toBe(0);
  });

  it("records nothing for an empty list", async () => {
    expect(await recordOrders(db, [], NOW)).toBe(0);
    expect(await db.brokerOrder.count()).toBe(0);
  });
});

describe("portfolio ingest with orders", () => {
  it("stores orders and the approvals setting, and raises an alert for new orders", async () => {
    const result = await ingestPortfolio(db, { provider: provider(portfolio({ orders: [order()], tradeApprovals: true })), now: NOW });
    expect(result).toMatchObject({ status: "ok", written: 1, alert: "1 new order Dawn didn't place; see Today. Kill switch turned on" });
    const run = await db.ingestRun.findUniqueOrThrow({ where: { id: result.runId } });
    expect(run.detail).toBe("1 new order Dawn didn't place; see Today. Kill switch turned on");
    const snap = await db.portfolioSnapshot.findFirstOrThrow();
    expect(snap.tradeApprovals).toBe(true);
  });

  it("pluralizes the alert", async () => {
    const orders = [order(), order({ brokerId: "ord-2" }), order({ brokerId: "ord-3" })];
    const result = await ingestPortfolio(db, { provider: provider(portfolio({ orders })), now: NOW });
    expect(result.alert).toBe("3 new orders Dawn didn't place; see Today");
  });

  it("raises no alert when there are no orders, and stores a null setting when it wasn't read", async () => {
    const result = await ingestPortfolio(db, { provider: provider(portfolio({ orders: [] })), now: NOW });
    expect(result.status).toBe("ok");
    expect(result.alert).toBeUndefined();
    expect((await db.portfolioSnapshot.findFirstOrThrow()).tradeApprovals).toBeNull();
  });

  it("rejects the whole snapshot when an order is malformed, writing no orders", async () => {
    const bad = portfolio({ orders: [order({ side: "short" as "buy" })] });
    const result = await ingestPortfolio(db, { provider: provider(bad), now: NOW });
    expect(result.status).toBe("partial");
    expect(result.written).toBe(0);
    expect(await db.brokerOrder.count()).toBe(0);
    expect(await db.portfolioSnapshot.count()).toBe(0);
  });
});

describe("unexpected orders on Today", () => {
  it("lists unseen orders Dawn didn't place, newest first", async () => {
    await recordOrders(
      db,
      [order({ brokerId: "old", createdAt: new Date("2026-12-17T15:00:00Z") }), order({ brokerId: "new", symbol: "BBB" })],
      NOW,
    );
    const view = await unexpectedOrders(db);
    expect(view.total).toBe(2);
    expect(view.orders.map((o) => o.symbol)).toEqual(["BBB", "AAA"]);
  });

  it("leaves out orders Dawn placed", async () => {
    await recordOrders(db, [order()], NOW);
    await db.brokerOrder.updateMany({ data: { placedByDawn: true } });
    expect((await unexpectedOrders(db)).total).toBe(0);
  });

  it("lists at most 20 but counts them all", async () => {
    await recordOrders(db, Array.from({ length: 23 }, (_, i) => order({ brokerId: `ord-${i}` })), NOW);
    const view = await unexpectedOrders(db);
    expect(view.total).toBe(23);
    expect(view.orders).toHaveLength(20);
  });
});

describe("who placed an order", () => {
  it.each([
    [{ placedAgent: "some-agent", agentInitiated: true }, 'placed by agent "some-agent"'],
    [{ placedAgent: "some-agent", agentInitiated: null }, 'placed by agent "some-agent"'],
    [{ placedAgent: "user", agentInitiated: true }, "started by an agent, approved in the Robinhood app"],
    [{ placedAgent: "user", agentInitiated: false }, "not from an agent"],
    [{ placedAgent: null, agentInitiated: true }, "started by an agent, approved in the Robinhood app"],
    [{ placedAgent: null, agentInitiated: null }, "placed by an unknown source"],
  ])("describes %o", (o, text) => {
    expect(placedBy(o)).toBe(text);
  });

  it("carries the agent fields through to the alert", async () => {
    await recordOrders(db, [order({ placedAgent: "some-agent", agentInitiated: true })], NOW);
    expect((await unexpectedOrders(db)).orders[0]).toMatchObject({ placedAgent: "some-agent", agentInitiated: true });
  });
});

describe("marking orders seen", () => {
  it("marks only the given unseen orders", async () => {
    await recordOrders(db, [order(), order({ brokerId: "ord-2" })], NOW);
    const [first] = await db.brokerOrder.findMany({ orderBy: { id: "asc" } });
    expect(await acknowledgeOrders(db, [first.id], LATER)).toBe(1);
    const view = await unexpectedOrders(db);
    expect(view.total).toBe(1);
    expect((await db.brokerOrder.findUniqueOrThrow({ where: { id: first.id } })).acknowledgedAt).toEqual(LATER);
  });

  it("doesn't change an order already marked seen", async () => {
    await recordOrders(db, [order()], NOW);
    const { id } = await db.brokerOrder.findFirstOrThrow();
    await acknowledgeOrders(db, [id], NOW);
    expect(await acknowledgeOrders(db, [id], LATER)).toBe(0);
    expect((await db.brokerOrder.findUniqueOrThrow({ where: { id } })).acknowledgedAt).toEqual(NOW);
  });

  it("can't mark an order Dawn placed, and ignores unknown ids or an empty list", async () => {
    await recordOrders(db, [order()], NOW);
    const { id } = await db.brokerOrder.findFirstOrThrow();
    await db.brokerOrder.update({ where: { id }, data: { placedByDawn: true } });
    expect(await acknowledgeOrders(db, [id, 99999], NOW)).toBe(0);
    expect(await acknowledgeOrders(db, [], NOW)).toBe(0);
    expect((await db.brokerOrder.findUniqueOrThrow({ where: { id } })).acknowledgedAt).toBeNull();
  });
});

describe("the approvals reading", () => {
  it("is null until a snapshot includes it", async () => {
    await db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1, cash: 1, buyingPower: 1 } });
    expect(await approvalsReading(db, LATER)).toBeNull();
  });

  it("uses the latest snapshot that read it, not one in the future", async () => {
    await db.portfolioSnapshot.create({ data: { ts: new Date("2026-12-18T14:00:00Z"), accountValue: 1, cash: 1, buyingPower: 1, tradeApprovals: true } });
    await db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1, cash: 1, buyingPower: 1, tradeApprovals: false } });
    await db.portfolioSnapshot.create({ data: { ts: LATER, accountValue: 1, cash: 1, buyingPower: 1 } });
    await db.portfolioSnapshot.create({ data: { ts: new Date("2026-12-19T15:00:00Z"), accountValue: 1, cash: 1, buyingPower: 1, tradeApprovals: true } });
    expect(await approvalsReading(db, LATER)).toEqual({ on: false, at: NOW });
  });
});

describe("the Orders health check", () => {
  const check = async () => (await health(db, LATER)).checks.find((c) => c.name === "Orders");

  it("is fine with no orders and says the setting hasn't been read", async () => {
    expect(await check()).toMatchObject({ ok: true, at: null, text: "No orders Dawn didn't place. Robinhood's trade approvals setting hasn't been read yet." });
  });

  it("shows the approvals setting when it has been read", async () => {
    await db.portfolioSnapshot.create({ data: { ts: NOW, accountValue: 1, cash: 1, buyingPower: 1, tradeApprovals: true } });
    expect(await check()).toMatchObject({ ok: true, at: NOW, text: "No orders Dawn didn't place. Robinhood trade approvals are on." });
  });

  it("fails while an unexpected order is unseen, and recovers once it's marked seen", async () => {
    await recordOrders(db, [order()], NOW);
    expect(await check()).toMatchObject({ ok: false, text: expect.stringContaining("1 order Dawn didn't place.") });
    expect((await health(db, LATER)).ok).toBe(false);
    const { id } = await db.brokerOrder.findFirstOrThrow();
    await acknowledgeOrders(db, [id], LATER);
    expect(await check()).toMatchObject({ ok: true });
  });
});
