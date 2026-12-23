// The kill switch: its state, who can change it, and what it stops. Orders,
// PINs and picks are made up.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { acknowledgeOrders } from "@/lib/dashboard/orders";
import { ingestPortfolio } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { exitsText, haltEverything, readKillSwitch, SOURCE_TEXT, stopOnUnknownOrders, turnOff, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { main as terminal } from "../scripts/kill-switch";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2026-12-22T15:00:00Z");
const PIN = "482916";
const broken = { killSwitchChange: { findFirst: async () => { throw new Error("no such table"); } } } as unknown as PrismaClient;

let n = 0;
const order = (over: { placedByDawn?: boolean; acknowledgedAt?: Date | null } = {}) =>
  db.brokerOrder.create({ data: { brokerId: `made-up-${++n}`, symbol: "FICT", side: "buy", quantity: 1, state: "filled", createdAt: NOW, firstSeenAt: NOW, lastSeenAt: NOW, ...over } });
const rows = () => db.killSwitchChange.findMany({ orderBy: { id: "asc" }, select: { on: true, source: true } });

beforeEach(async () => {
  await db.killSwitchChange.deleteMany();
  await db.brokerOrder.deleteMany();
  await db.portfolioSnapshot.deleteMany();
  await db.pinCredential.deleteMany();
  await db.securityEvent.deleteMany();
});

describe("turning it on", () => {
  it("starts off, turns on at once with no PIN, and remembers when and who", async () => {
    expect(await readKillSwitch(db)).toEqual({ on: false, since: null, source: null, exitsHalted: false });
    expect(await turnOn(db, "you", NOW)).toBe(true);
    expect(await readKillSwitch(db)).toEqual({ on: true, since: NOW, source: "you", exitsHalted: false });
  });

  it("does nothing when it's already on, so the first time and reason stay", async () => {
    await turnOn(db, "you", NOW);
    expect(await turnOn(db, "unknown-order", new Date(NOW.getTime() + 1000))).toBe(false);
    expect(await readKillSwitch(db)).toMatchObject({ since: NOW, source: "you" });
    expect(await rows()).toHaveLength(1);
  });

  it("\"Halt everything\" adds to a switch that's off or already on, once, and turning it on again doesn't undo it", async () => {
    expect(await haltEverything(db, "you", NOW)).toBe(true);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "you", exitsHalted: true });
    expect(await haltEverything(db, "terminal", NOW)).toBe(false);
    expect(await turnOn(db, "order-problem", NOW)).toBe(false);
    expect(await readKillSwitch(db)).toMatchObject({ exitsHalted: true });
    await db.killSwitchChange.deleteMany();
    await turnOn(db, "unknown-order", NOW);
    expect(await haltEverything(db, "you", NOW)).toBe(true);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, exitsHalted: true });
  });

  it("says what happens to sales only where Dawn can sell", () => {
    expect(exitsText({ exitsHalted: false }, true)).toMatch(/still sells/);
    expect(exitsText({ exitsHalted: true }, true)).toMatch(/aren't protected/);
    expect(exitsText({ exitsHalted: true }, false)).toBe("");
  });

  it("the terminal can halt everything too, and says so", async () => {
    const lines: string[] = [];
    expect(await terminal(db, ["--halt"], (l) => lines.push(l), NOW)).toBe(0);
    expect(await terminal(db, ["--halt"], (l) => lines.push(l), NOW)).toBe(0);
    expect(await terminal(db, [], (l) => lines.push(l), NOW)).toBe(0);
    expect(lines).toEqual([expect.stringContaining("Everything is halted"), "Everything was already halted.", expect.stringMatching(/is ON.*Everything is halted/)]);
    expect(await terminal(db, ["--halt", "--on"], () => {}, NOW)).toBe(1);
    expect(await db.killSwitchChange.count()).toBe(1);
  });

  it("counts as on when it can't be read, or a stored reason makes no sense", async () => {
    expect(await readKillSwitch(broken)).toEqual({ on: true, since: null, source: "unreadable", exitsHalted: true });
    await db.killSwitchChange.create({ data: { at: NOW, on: true, source: "nonsense" } });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unreadable" });
  });

  it("stays on whichever of two simultaneous presses wins", async () => {
    await Promise.all([turnOn(db, "you", NOW), turnOn(db, "terminal", NOW)]);
    expect((await readKillSwitch(db)).on).toBe(true);
  });

  it("has words for every reason", () => {
    for (const text of Object.values(SOURCE_TEXT)) expect(text).toMatch(/\.$/);
  });
});

describe("turning it off", () => {
  beforeEach(async () => { await turnOn(db, "you", NOW); });

  it("needs the right PIN, and keeps the history", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await turnOff(db, PIN, NOW)).toMatchObject({ ok: true });
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(await rows()).toEqual([{ on: true, source: "you" }, { on: false, source: "you" }]);
  });

  it.each([["wrong", "111111", /Wrong PIN/], ["missing", null, /6 to 12 digits/], ["too short", "123", /6 to 12 digits/], ["not text", 482916, /6 to 12 digits/]])(
    "stays on with a %s PIN", async (_name, pin, message) => {
      await setFirstPin(db, PIN, NOW);
      const r = await turnOff(db, pin, NOW);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(message);
      expect((await readKillSwitch(db)).on).toBe(true);
    });

  it("stays on when no PIN is set, or while the PIN is locked", async () => {
    expect((await turnOff(db, PIN, NOW)).message).toMatch(/Set a PIN first/);
    await setFirstPin(db, PIN, NOW);
    for (let i = 0; i < 5; i++) await turnOff(db, "111111", NOW);
    expect((await turnOff(db, PIN, NOW)).message).toMatch(/Too many wrong PINs/);
    expect((await readKillSwitch(db)).on).toBe(true);
  });

  it("is refused until every order Dawn didn't place is marked as seen, without using up a PIN try", async () => {
    await setFirstPin(db, PIN, NOW);
    const o = await order();
    await order({ placedByDawn: true });
    const r = await turnOff(db, "111111", NOW);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/mark them as seen/) });
    expect(await db.securityEvent.count({ where: { kind: "pin-wrong" } })).toBe(0);
    await acknowledgeOrders(db, [o.id], NOW);
    expect(await turnOff(db, PIN, NOW)).toMatchObject({ ok: true });
  });

  it("stays on when such an order arrives while it's being turned off", async () => {
    await setFirstPin(db, PIN, NOW);
    // The order lands after the first check, before the change is saved.
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== "$transaction") return Reflect.get(target, key);
        return async (work: never) => { await order(); return target.$transaction(work); };
      },
    });
    expect(await turnOff(racing, PIN, NOW)).toMatchObject({ ok: false, message: expect.stringMatching(/mark them as seen/) });
    expect(await rows()).toEqual([{ on: true, source: "you" }]);
  });

  it("says so when it's already off or can't be read, and asks for no PIN", async () => {
    await db.killSwitchChange.deleteMany();
    expect(await turnOff(db, null, NOW)).toEqual({ ok: true, message: "The kill switch is already off." });
    expect(await rows()).toEqual([]);
    expect(await turnOff(broken, PIN, NOW)).toMatchObject({ ok: false, message: expect.stringMatching(/can't read/) });
  });
});

describe("an order Dawn didn't place", () => {
  it("turns it on; one marked as seen, or placed by Dawn, doesn't", async () => {
    await order({ acknowledgedAt: NOW });
    await order({ placedByDawn: true });
    expect(await stopOnUnknownOrders(db, NOW)).toBe(false);
    await order();
    expect(await stopOnUnknownOrders(db, NOW)).toBe(true);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "unknown-order" });
    expect(await stopOnUnknownOrders(db, NOW)).toBe(false); // already on: no second row
    expect(await rows()).toHaveLength(1);
  });

  const provider = (orders: object[], ts = NOW) => ({
    name: "stub", getDailyBars: async () => [], getQuotes: async () => [],
    getPortfolio: async () => ({ ts, accountValue: 100, cash: 100, buyingPower: 100, positions: [], orders }),
  }) as unknown as MarketDataProvider;
  const placed = { brokerId: "made-up-x", symbol: "FICT", side: "buy", quantity: 1, state: "filled", createdAt: NOW, placedAgent: "user", agentInitiated: false };

  it("turns it on during the same portfolio refresh that found it, and the log line says so", async () => {
    const r = await ingestPortfolio(db, { provider: provider([placed]), now: NOW });
    expect(r.status).toBe("ok");
    expect(r.alert).toMatch(/Kill switch turned on/);
    expect((await readKillSwitch(db)).source).toBe("unknown-order");
  });

  it("doesn't turn it back on for an order already marked as seen", async () => {
    await ingestPortfolio(db, { provider: provider([placed]), now: NOW });
    await setFirstPin(db, PIN, NOW);
    const [o] = await db.brokerOrder.findMany();
    await acknowledgeOrders(db, [o.id], NOW);
    expect((await turnOff(db, PIN, NOW)).ok).toBe(true);
    const later = new Date(NOW.getTime() + 3_600_000);
    await ingestPortfolio(db, { provider: provider([placed], later), now: later });
    expect((await readKillSwitch(db)).on).toBe(false);
  });

  it("leaves it off when a refresh finds no such order", async () => {
    await ingestPortfolio(db, { provider: provider([]), now: NOW });
    expect((await readKillSwitch(db)).on).toBe(false);
  });
});

describe("npm run kill-switch", () => {
  it("shows the state, turns it on, and has no way to turn it off", async () => {
    const log = vi.fn();
    expect(await terminal(db, [], log, NOW)).toBe(0);
    expect(log).toHaveBeenLastCalledWith("The kill switch is off.");
    expect(await terminal(db, ["--on"], log, NOW)).toBe(0);
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "terminal" });
    expect(await terminal(db, ["--on"], log, NOW)).toBe(0);
    expect(log).toHaveBeenLastCalledWith("The kill switch was already on.");
    await terminal(db, [], log, NOW);
    expect(log.mock.lastCall![0]).toMatch(/is ON\. It was turned on from a terminal/);
    for (const args of [["--off"], ["off"], ["--on", "--off"]]) expect(await terminal(db, args, log, NOW)).toBe(1);
    expect((await readKillSwitch(db)).on).toBe(true);
  });
});
