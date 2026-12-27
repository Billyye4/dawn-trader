// The life of an order as pure functions, and what the pretend broker's preview
// is compared with. No database.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { orderReadingSchema, placedSchema, previewDifference, previewSchema, type OrderToSend } from "@/lib/execution/broker";
import { brokerMeaning, canFollow, isFinished, isOrderStatus, ORDER_STATUSES, step, type OrderStatus, type Progress } from "@/lib/execution/state";
import { canSendOrders, makeOrderBroker } from "@/lib/execution/make-broker";
import { retryWaitMs } from "@/lib/execution/submit";

const open = (over: Partial<Progress> = {}): Progress => ({ status: "open", quantity: 4, filledQty: 0, ...over });

describe("statuses", () => {
  it("a finished order can never change again", () => {
    for (const s of ["filled", "cancelled", "rejected", "not-sent"] as const) {
      expect(isFinished(s)).toBe(true);
      for (const to of ORDER_STATUSES) expect(canFollow(s, to)).toBe(false);
    }
    expect(["sending", "unknown", "open"].map((s) => isFinished(s as OrderStatus))).toEqual([false, false, false]);
  });
  it("nothing goes back to sending, and only an order with no answer yet can end as not sent", () => {
    for (const from of ORDER_STATUSES) {
      expect(canFollow(from, "sending")).toBe(false);
      expect(canFollow(from, "not-sent")).toBe(from === "unknown" || from === "sending");
    }
  });
  it("knows its own statuses only", () => {
    expect(isOrderStatus("open")).toBe(true);
    expect(isOrderStatus("Open")).toBe(false);
  });
});

describe("a broker's state", () => {
  it.each([["queued", "open"], ["PARTIALLY_FILLED", "open"], ["pending_cancelled", "open"], ["filled", "filled"], ["cancelled", "cancelled"], ["partially_filled_rest_cancelled", "cancelled"], ["rejected", "rejected"], ["failed", "rejected"]])("%s means %s", (state, meaning) => {
    expect(brokerMeaning(state)).toBe(meaning);
  });
  it.each(["", "done", "constructor", "__proto__", "toString"])("%j is unknown", (state) => {
    expect(brokerMeaning(state)).toBeNull();
    expect(step(open(), { state, filledQuantity: 0 }).kind).toBe("problem");
  });
});

describe("a new reading", () => {
  it("records fills as they grow, and the end", () => {
    expect(step(open(), { state: "queued", filledQuantity: 0 })).toEqual({ kind: "same" });
    expect(step(open(), { state: "partially_filled", filledQuantity: 2 })).toEqual({ kind: "change", status: "open", filledQty: 2 });
    expect(step(open({ filledQty: 2 }), { state: "filled", filledQuantity: 4 })).toEqual({ kind: "change", status: "filled", filledQty: 4 });
    expect(step(open(), { state: "cancelled", filledQuantity: 3 })).toEqual({ kind: "change", status: "cancelled", filledQty: 3 });
    expect(step(open(), { state: "rejected", filledQuantity: 0 })).toEqual({ kind: "change", status: "rejected", filledQty: 0 });
    expect(step(open({ status: "filled", filledQty: 4 }), { state: "filled", filledQuantity: 4 })).toEqual({ kind: "same" });
  });
  it.each<[string, Progress, string, number, RegExp]>([
    ["more filled than ordered", open(), "filled", 5, /more shares/],
    ["fewer filled than before", open({ filledQty: 3 }), "partially_filled", 2, /fewer shares/],
    ["part of a share", open(), "partially_filled", 1.5, /whole number/],
    ["a negative fill", open(), "partially_filled", -1, /whole number/],
    ["filled without every share", open(), "filled", 3, /not for every share/],
    ["rejected with shares filled", open(), "rejected", 1, /rejected, but/],
    ["a finished order open again", open({ status: "cancelled", filledQty: 1 }), "queued", 1, /already finished/],
    ["a cancelled order filled after all", open({ status: "cancelled", filledQty: 1 }), "filled", 4, /already finished/],
    ["a cancelled order with more filled", open({ status: "cancelled", filledQty: 1 }), "cancelled", 2, /already finished/],
  ])("%s is a problem, and changes nothing", (_name, order, state, filledQuantity, detail) => {
    const r = step(order, { state, filledQuantity });
    expect(r.kind).toBe("problem");
    expect(r.kind === "problem" && r.detail).toMatch(detail);
  });
  it("whatever arrives, shares never go down or past the order, and a finished order stays finished", () => {
    const states = ["queued", "partially_filled", "filled", "cancelled", "rejected", "nonsense"];
    fc.assert(fc.property(fc.array(fc.record({ state: fc.constantFrom(...states), filledQuantity: fc.integer({ min: -1, max: 6 }) }), { maxLength: 12 }), (readings) => {
      let order = open();
      for (const r of readings) {
        const next = step(order, r);
        if (next.kind !== "change") continue;
        expect(isFinished(order.status)).toBe(false);
        expect(next.filledQty).toBeGreaterThanOrEqual(order.filledQty);
        expect(next.filledQty).toBeLessThanOrEqual(order.quantity);
        order = { ...order, status: next.status, filledQty: next.filledQty };
      }
    }));
  });
});

describe("the broker's answers", () => {
  const order: OrderToSend = { key: "k", symbol: "TEST", side: "buy", type: "limit", quantity: 4, limitCents: 2001 };
  it.each([["symbol", "OTHR", "stock"], ["side", "sell", "side"], ["type", "market", "order type"], ["quantity", 5, "number of shares"], ["limitCents", 2002, "price"]])("a preview with a different %s is noticed", (field, value, named) => {
    const same = { symbol: "TEST", side: "buy", type: "limit", quantity: 4, limitCents: 2001, stopCents: null };
    expect(previewDifference(order, same)).toBeNull();
    expect(previewDifference(order, { ...same, [field]: value })).toBe(named);
  });
  it("a stop and a limit order are never taken for each other", () => {
    const stop: OrderToSend = { key: "k", symbol: "TEST", side: "sell", type: "stop", quantity: 4, stopCents: 1900 };
    const same = { symbol: "TEST", side: "sell", type: "stop", quantity: 4, limitCents: null, stopCents: 1900 };
    expect(previewDifference(stop, same)).toBeNull();
    expect(previewDifference(stop, { ...same, stopCents: 1901 })).toBe("stop price");
    expect(previewDifference(stop, { ...same, stopCents: null })).toBe("stop price");
    expect(previewDifference(stop, { ...same, limitCents: 1880 })).toBe("price"); // a stop limit order, which may never sell
    expect(previewDifference(stop, { ...same, type: "limit" })).toBe("order type");
    expect(previewDifference(order, { ...same, side: "buy", type: "limit", limitCents: 2001 })).toBe("stop price");
    // An answer that leaves the stop price out reads as having none.
    expect(previewDifference(stop, previewSchema.parse({ symbol: "TEST", side: "sell", type: "stop", quantity: 4, limitCents: null }))).toBe("stop price");
  });
  it.each([[{ kind: "accepted" }], [{ kind: "accepted", brokerId: "" }], [{ kind: "maybe" }], [null], ["ok"], [{}]])("%j isn't an answer", (raw) => {
    expect(placedSchema.safeParse(raw).success).toBe(false);
  });
  it("an order reading without a number of filled shares isn't used", () => {
    expect(orderReadingSchema.safeParse({ brokerId: "a", symbol: "TEST", side: "buy", quantity: 4, state: "filled", createdAt: new Date(), placedAgent: null, agentInitiated: null, limitCents: 2001, avgFillPrice: null }).success).toBe(false);
  });
});

describe("where orders can go", () => {
  it.each(["file:C:/Users/someone/Dawn/dawn.db", "file:./data/dev.db", "file:/tmp/test.db"])("%s has no broker", (DATABASE_URL) => {
    expect(canSendOrders({ DATABASE_URL })).toBe(false);
    expect(makeOrderBroker(null as never, { DATABASE_URL })).toBeNull();
  });
  it("a demo database has only the pretend one", () => {
    expect(makeOrderBroker(null as never, { DATABASE_URL: "file:./data/demo.db" })?.name).toBe("pretend");
  });
});

it("an order that can't be sent yet is tried each minute 5 times, then every 5 minutes", () => {
  expect([0, 1, 5, 6, 50].map(retryWaitMs)).toEqual([0, 60_000, 60_000, 300_000, 300_000]);
});
