// What you see and answer about orders: the inbox's states, the words for each
// status, the form for a lost order, and how orders count against the limits.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), holder: { db: null as unknown }, env: { DATABASE_URL: "file:C:/somewhere/dawn.db", DAWN_MAX_ORDER_USD: 100, DAWN_MAX_DAILY_ORDER_USD: 300 } };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.holder.db; } }));
vi.mock("@/lib/env", async (original) => ({ ...(await original<typeof import("@/lib/env")>()), env: mocks.env }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import type { Order } from "@/generated/prisma/client";
import { approvePick } from "@/app/inbox/actions";
import { answerNotSent } from "@/app/positions/actions";
import { loadInbox, loadWaiting, tabOf } from "@/lib/approvals/inbox";
import { withdraw } from "@/lib/approvals/store";
import { formatLimit, fromDisplay, isRiskier } from "@/lib/checklist/limit-edits";
import { resolveLimits } from "@/lib/checklist/limits";
import { ownOrders } from "@/lib/execution/activity";
import { boughtWhen, exitStatus, orderStatus, orderTitle, placeBetween } from "@/lib/execution/describe";
import type { OpenEntry } from "@/lib/execution/entries";
import { setFirstPin } from "@/lib/security/pin";
import { approveFast, approveIt, market, MINUTE, SECOND } from "./helpers/broker";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, CEILINGS, NOW, PIN, reset } from "./helpers/picks";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);
const later = (ms: number) => new Date(NOW.getTime() + ms);
let id: number;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.env.DATABASE_URL = "file:C:/somewhere/dawn.db";
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db); await setFirstPin(db, PIN, NOW);
  id = (await addPick(db)).id;
});
afterEach(() => { vi.useRealTimers(); });

const item = async (now = NOW) => (await loadInbox(db, CEILINGS, now)).find((i) => i.pick.id === id)!;
let n = 0;
const addOrder = async (over: Partial<Order> = {}, symbol = "TEST") => {
  const pick = await addPick(db, { symbol });
  return db.order.create({ data: { suggestionId: pick.id, key: `k-${++n}`, symbol, side: "buy", quantity: 4, limitCents: 2001, stopCents: 1801, targetCents: 2301, switchId: 0, status: "open", startedAt: NOW, cancelAfter: later(10 * MINUTE), ...over } });
};

describe("the inbox", () => {
  it("follows an order from approved to filled", async () => {
    const m = market();
    await approveFast(db, id);
    expect((await item()).state).toBe("approved");
    await m.run(db);
    expect((await item()).state).toBe("ordering");
    expect(tabOf("ordering")).toBe("waiting");
    expect(await loadWaiting(db, CEILINGS, NOW)).toEqual([]); // nothing for you to answer
    m.m.now = later(30 * SECOND); await m.run(db);
    expect((await item()).state).toBe("ordered");
    expect(tabOf("ordered")).toBe("history");
    expect((await item(later(3 * 24 * 60 * MINUTE))).state).toBe("ordered"); // not "expired" later
  });

  it("says why an approved order hasn't been sent, but not why an earlier approval was refused", async () => {
    await db.riskEvent.create({ data: { ts: later(-MINUTE), suggestionId: id, rule: "quote", detail: "An old reason." } });
    await approveFast(db, id);
    expect((await item()).notSent).toBeNull();
    const m = market();
    m.m.quote.bid = null;
    await m.run(db);
    expect((await item()).notSent).toMatch(/isn't usable/);
    // The same rule as the old one, so this checks the new reason was saved at all.
    expect(await db.riskEvent.count()).toBe(2);
    m.m.quote.bid = 19.99; m.m.now = later(MINUTE);
    await m.run(db);
    expect((await item(m.m.now)).notSent).toBeNull();
  });

  it("only a demo is told its order will be sent", async () => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ id: String(id), quantity: "4", limitCents: "2001", pin: PIN })) f.set(k, v);
    expect((await approvePick(null, f))?.message).toMatch(/Nothing was sent/);
    await db.approval.deleteMany();
    mocks.env.DATABASE_URL = "file:./data/demo.db";
    expect((await approvePick(null, f))?.message).toMatch(/then sends it/);
  });
});

it("every status has its own words", () => {
  const o = (over: Partial<Order>) => orderStatus({ status: "open", quantity: 4, filledQty: 0, looks: 0, startedAt: NOW, cancelAfter: later(6 * MINUTE), cancelReason: null, ...over } as Order, later(5 * MINUTE));
  expect([
    o({ status: "sending" }), o({ status: "unknown", looks: 2 }), o({ status: "unknown", looks: 3 }), o({ cancelAfter: later(11 * MINUTE) }), o({ filledQty: 2 }), o({ cancelReason: "x" }), o({ cancelReason: "x", filledQty: 1 }),
    o({ status: "filled", filledQty: 4 }), o({ status: "cancelled" }), o({ status: "cancelled", filledQty: 1 }), o({ status: "rejected" }), o({ status: "not-sent", looks: 3 }), o({ status: "not-sent" }), o({ status: "?" }),
  ]).toEqual([
    "Sending", "Checking whether it went through", "Needs your answer", "Open, 6 m left", "2 of 4 filled, 1 m left", "Cancelling", "Cancelling the rest, 1 of 4 filled",
    "Filled", "Cancelled, nothing bought", "Cancelled, 1 of 4 filled", "Refused by the broker", "Not sent", "Never reached the broker", "Unknown status",
  ]);
});

describe("answering that a lost order isn't there", () => {
  const form = (values: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(values)) f.set(k, v); return f; };
  const lost = () => addOrder({ status: "unknown", looks: 3, startedAt: later(-5 * MINUTE) });

  it("needs the session, a real id and the PIN", async () => {
    const o = await lost();
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await answerNotSent(null, form({ id: String(o.id), pin: PIN }))).toEqual({ ok: false, message: "Your session has expired." });
    mocks.assertSession.mockRejectedValueOnce(new Error("boom"));
    await expect(answerNotSent(null, form({ id: String(o.id), pin: PIN }))).rejects.toThrow("boom");
    for (const bad of ["", "abc", "-1", "1.5"]) expect(await answerNotSent(null, form({ id: bad, pin: PIN }))).toMatchObject({ ok: false });
    for (const pin of ["", "111111"]) expect(await answerNotSent(null, form({ id: String(o.id), pin }))).toMatchObject({ ok: false });
    expect(await db.order.findUnique({ where: { id: o.id } })).toMatchObject({ status: "unknown" });
    expect(await answerNotSent(null, form({ id: String(o.id), pin: PIN }))).toMatchObject({ ok: true });
    expect(await answerNotSent(null, form({ id: String(o.id), pin: PIN }))).toMatchObject({ ok: false }); // twice
    expect(await db.orderEvent.count()).toBe(1);
  });

  it.each(["open", "filled", "sending"])("an order that's %s can't be settled this way", async (status) => {
    const o = await addOrder({ status, looks: 9, startedAt: later(-60 * MINUTE), finishedAt: status === "filled" ? NOW : null });
    expect(await answerNotSent(null, form({ id: String(o.id), pin: PIN }))).toEqual({ ok: false, message: "That order isn't waiting for an answer any more. Reload the page." });
  });
});

describe("Dawn's own orders count against the limits", () => {
  const own = (readingAt = later(-5 * MINUTE)) => ownOrders(db, NOW, readingAt, new Date("2027-01-05T05:00:00Z"));
  const HOUR = 60 * MINUTE;

  it("in full while unfinished, and only the filled shares after", async () => {
    await addOrder({ startedAt: later(-MINUTE) });
    await addOrder({ status: "cancelled", filledQty: 1, startedAt: later(-20 * MINUTE), finishedAt: later(-MINUTE) }, "OTHR");
    await addOrder({ status: "rejected", startedAt: later(-3 * HOUR), finishedAt: later(-3 * HOUR) }, "NONE");
    expect(await own()).toEqual({
      last24h: 3, last10m: 1, value24hCents: 4 * 2001 + 2001, unfinished: ["TEST"], boughtSince: ["OTHR", "TEST"],
      uncounted: [{ symbol: "TEST", quantity: 4, valueCents: 8004 }, { symbol: "OTHR", quantity: 1, valueCents: 2001 }],
    });
  });

  it("not twice: a fill the account reading already includes isn't added again", async () => {
    await addOrder({ status: "filled", filledQty: 4, startedAt: later(-HOUR), finishedAt: later(-10 * MINUTE) });
    expect((await own(later(-5 * MINUTE))).uncounted).toEqual([]);
    expect((await own(later(-10 * MINUTE))).uncounted).toHaveLength(1); // read at the same moment: counted, to be safe
  });

  it("until 24 hours and 10 minutes have passed, unless still unfinished", async () => {
    const o = await addOrder({ status: "filled", filledQty: 4, startedAt: later(-10 * MINUTE), finishedAt: later(-9 * MINUTE) });
    expect((await own()).last10m).toBe(0);
    await db.order.update({ where: { id: o.id }, data: { startedAt: later(-10 * MINUTE + 1) } });
    expect((await own()).last10m).toBe(1);
    await db.order.update({ where: { id: o.id }, data: { startedAt: later(-24 * HOUR) } });
    expect(await own()).toMatchObject({ last24h: 0, value24hCents: 0, boughtSince: [] });
    await db.order.update({ where: { id: o.id }, data: { status: "unknown", filledQty: 0, startedAt: later(-30 * 24 * HOUR), finishedAt: null } });
    expect(await own()).toMatchObject({ last24h: 1, value24hCents: 8004, unfinished: ["TEST"], boughtSince: ["TEST"] });
  });

  it("a third order in 10 minutes waits, and so does a second for the same stock", async () => {
    await db.riskLimitChange.create({ data: { key: "maxDayTrades", oldValue: 2, newValue: 3, riskier: true, requestedAt: later(-MINUTE), effectiveAt: later(-MINUTE) } });
    const done = { status: "rejected", startedAt: later(-MINUTE), finishedAt: later(-MINUTE) };
    await addOrder(done, "AAA"); await addOrder(done, "BBB");
    const m = market();
    await approveFast(db, id);
    await m.run(db);
    expect([m.broker.placeCalls, (await db.riskEvent.findFirst())?.rule]).toEqual([0, "throttle"]);
    await db.order.updateMany({ data: { startedAt: later(-11 * MINUTE) } });
    await db.order.updateMany({ where: { symbol: "AAA" }, data: { symbol: "TEST", status: "open", finishedAt: null, brokerId: "x" } });
    expect((await loadInbox(db, CEILINGS, NOW)).filter((i) => i.state === "waiting")).toEqual([]);
    await withdraw(db, id, NOW); // or its own open approval is the reason
    const again = await addPick(db);
    expect((await approveIt(db, again.id)).message).toMatch(/hasn't finished yet/);
  });

  it("a fifth order in 24 hours waits", async () => {
    for (const s of ["AAA", "BBB", "CCC", "DDD"]) await addOrder({ status: "rejected", startedAt: later(-HOUR), finishedAt: later(-HOUR) }, s);
    expect((await approveIt(db, id)).message).toMatch(/4 orders in the last 24 hours/);
  });
});

describe("the limit on how long a buy stays open", () => {
  it("is 10 minutes, 1 to 60, and longer is riskier", () => {
    expect(resolveLimits()).toMatchObject({ limits: { entryOrderMinutes: 10 } });
    expect([0, 61, 2.5].map((entryOrderMinutes) => resolveLimits({ entryOrderMinutes }).ok)).toEqual([false, false, false]);
    expect([1, 60].map((entryOrderMinutes) => resolveLimits({ entryOrderMinutes }).ok)).toEqual([true, true]);
    expect([isRiskier("entryOrderMinutes", 10, 11), isRiskier("entryOrderMinutes", 10, 9)]).toEqual([true, false]);
    expect([formatLimit("entryOrderMinutes", 10), formatLimit("entryOrderMinutes", 1)]).toEqual(["10 minutes", "1 minute"]);
    expect(fromDisplay("entryOrderMinutes", "15")).toBe(15);
  });
});

describe("the words for a sale", () => {
  const sale = (over: Partial<Order> = {}) => ({ side: "sell", symbol: "TEST", quantity: 4, limitCents: 1892, reason: "stop", attempt: 1, status: "open", filledQty: 0, cancelReason: null, cancelAfter: later(MINUTE), looks: 0, startedAt: NOW, finishedAt: null, ...over }) as Order;
  it("say which level, and which try", () => {
    expect(orderTitle(sale())).toBe("Sell 4 TEST at $18.92 or more · stop reached");
    expect(orderTitle(sale({ reason: "target", attempt: 3 }))).toBe("Sell 4 TEST at $18.92 or more · target reached · try 3");
    expect(orderTitle(sale({ reason: "time", limitCents: 2077 }))).toBe("Sell 4 TEST at $20.77 or more · day 20");
    expect(orderTitle(sale({ side: "buy", limitCents: 2001 }))).toBe("Buy 4 TEST at $20.01 or less");
    expect(orderStatus(sale({ status: "cancelled" }), NOW)).toBe("Cancelled, nothing sold");
    expect(orderStatus(sale({ status: "cancelled", side: "buy" }), NOW)).toBe("Cancelled, nothing bought");
  });

  it("count days in market time", () => {
    expect(boughtWhen(new Date("2027-01-05T05:00:00Z"), NOW)).toBe("today");
    expect(boughtWhen(new Date("2027-01-05T04:59:59Z"), NOW)).toBe("yesterday");
    expect(boughtWhen(new Date("2026-12-27T15:00:00Z"), NOW)).toBe("9 days ago");
    expect(boughtWhen(new Date("2026-10-25T15:00:00Z"), NOW)).toBe("72 days ago"); // across a clock change
  });

  it("place the price between the levels, and stop at the ends", () => {
    expect([1800, 1900, 2025, 2150, 9000].map((c) => placeBetween(c, 1900, 2150))).toEqual([0, 0, 0.5, 1, 1]);
    expect(placeBetween(1900, 1900, 1900)).toBe(0);
  });

  const state = { canSell: true, halted: false, marketOpen: true };
  const stop = (over: Partial<Order> = {}) => sale({ type: "stop", limitCents: 1900, ...over });
  it("name a stop and say how it's doing", () => {
    expect(orderTitle(stop({ quantity: 4, symbol: "TEST", attempt: 2 }))).toBe("Stop: sell 4 TEST if the price falls to $19.00");
    expect(orderStatus(stop(), NOW)).toBe("Held at the broker");
    expect(orderStatus(stop({ cancelReason: "Moving the stop." }), NOW)).toBe("Cancelling");
    expect(orderStatus(stop({ filledQty: 1, quantity: 4 }), NOW)).toBe("Selling, 1 of 4 filled");
    expect(orderStatus(stop({ status: "filled", filledQty: 4, quantity: 4 }), NOW)).toBe("Filled");
  });
  const open = (check: object | null = {}, sales: Order[] = [], startedAt = new Date("2026-12-30T17:30:00Z")) => ({
    entry: { stopCents: 1, targetCents: 2, startedAt }, sales, stop: sales.find((s) => s.type === "stop" && !s.finishedAt) ?? null, remaining: 4, stopCents: 1900, targetCents: 2150, splits: [],
    check: check && { checkedAt: NOW, lastCents: 2000, dueSince: null, rule: "crossed", detail: null, ...check },
  }) as unknown as OpenEntry;
  it.each([
    ["watching", open(), state, "Sells at $19.00 or below, at $21.50 or above, or near the close on Jan 28 (day 20).", false],
    ["past day 20, before its next check", open({}, [], new Date("2026-12-01T17:30:00Z")), state, "It's trading day 20 or later, so it sells at the next check.", false],
    ["not checked yet", open(null), state, "Waiting for the first price check.", false],
    ["the day it was bought", open({ rule: "sameDay", detail: "It waits." }), state, "It waits.", false],
    ["held up", open({ rule: "quote", detail: "The price is old." }), state, "The price is old.", true],
    ["due", open({ dueSince: NOW, detail: "The broker refused." }), state, "Should be sold. The broker refused.", true],
    ["selling", open({ dueSince: NOW }, [sale()]), state, "Selling now.", false],
    ["selling when halted", open({}, [sale()]), { ...state, halted: true }, "Not protected: you halted everything, so its sale is being cancelled.", true],
    ["a lost sale", open({}, [sale({ status: "unknown", looks: 3, startedAt: later(-5 * MINUTE) })]), state, "Not protected: Dawn lost track of a sale and needs your answer below.", true],
    ["halted", open({ dueSince: NOW }), { ...state, halted: true }, "Not protected: you halted everything.", true],
    ["closed", open(), { ...state, marketOpen: false }, "Checked again when the market opens.", false],
    ["overdue at the close", open({ dueSince: NOW }), { ...state, marketOpen: false }, "Should be sold. Dawn tries again when the market opens.", true],
    ["a stop at the broker", open({}, [stop()]), state, "A stop at $19.00 is held at the broker, so it works even while Dawn is off. Dawn sells at $21.50 or above, or near the close on Jan 28 (day 20).", false],
    ["a stop on the day it was bought", open({ rule: "sameDay", detail: "It waits." }, [stop({ limitCents: 1800 })]), state, "It waits. A stop at $18.00 is held at the broker, so it works even while Dawn is off.", false],
    ["a stop while the market is closed", open({}, [stop()]), { ...state, marketOpen: false }, "A stop at $19.00 is held at the broker. It sells only while the market is open.", false],
    ["a stop while halted", open({}, [stop()]), { ...state, halted: true }, "You halted everything, so Dawn sells nothing. A stop at $19.00 is held at the broker, so it works even while Dawn is off.", true],
    ["a stop and a price nobody could read", open({ rule: "quote", detail: "The price is old." }, [stop()]), state, "The price is old. A stop at $19.00 is held at the broker, so it works even while Dawn is off.", true],
    ["no stop where there should be one", open({ rule: "no-stop", detail: "No stop is held." }), state, "No stop is held.", true],
    ["a stop the broker should be selling", open({ rule: "broker-sells", dueSince: NOW, detail: "The broker should be selling." }, [stop()]), state, "Should be sold. The broker should be selling.", true],
    ["a sale the broker holds up, with its stop still there", open({ rule: "warning", dueSince: NOW, detail: "Robinhood has a warning." }, [stop()]), state, "Should be sold. Robinhood has a warning. A stop at $19.00 is held at the broker, so it works even while Dawn is off.", true],
    ["a stop being cancelled isn't held", open({ rule: "no-stop", detail: "The old one goes first." }, [stop({ cancelReason: "Moving the stop." })]), state, "The old one goes first.", true],
    ["a lost stop", open({}, [stop({ status: "unknown", looks: 3, startedAt: later(-5 * MINUTE) })]), state, "Not protected: Dawn lost track of its stop and needs your answer below.", true],
    ["a stop that isn't in the account", open({}, [stop({ problem: "It's gone.", looks: 3 })]), state, "Maybe not protected. It's gone.", true],
    ["selling after its stop was cancelled", open({ dueSince: NOW }, [stop({ status: "cancelled", finishedAt: NOW }), sale()]), state, "Selling now.", false],
    ["no broker", open(), { ...state, canSell: false }, "Dawn can't place orders here, so it won't sell.", true],
  ] as const)("%s", (_, entry, s, text, warn) => {
    expect(exitStatus(entry, NOW, s)).toEqual({ text, warn });
  });
});
