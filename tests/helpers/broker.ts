import type { PrismaClient } from "@/generated/prisma/client";
import { approve } from "@/lib/approvals/store";
import type { OrderBroker, OrderToSend } from "@/lib/execution/broker";
import type { ExitTimer } from "@/lib/execution/exits";
import { orderPass } from "@/lib/execution/loop";
import { PretendBroker, type Behaviour } from "@/lib/execution/pretend-broker";
import type { Tries } from "@/lib/execution/send";
import { addHistory, CEILINGS, HISTORY, NOW, ORDER, PIN } from "./picks";

/** What every order's own id looks like. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

/** A clock, a price and an account the test can change, with a pretend broker on them. With `stops`, it holds stops for Dawn. */
export function market(behave: (order: OrderToSend) => Behaviour = () => ({}), { stops = false } = {}) {
  const m = {
    now: NOW,
    quote: { last: 20, bid: 19.99 as number | null, ask: 20.01 as number | null, previousClose: 20 as number | null },
    account: { accountValue: 1000, cash: 500, buyingPower: 500, positions: [] as { symbol: string; quantity: number; avgCost: number | null; marketValue: number }[], tradeApprovals: !stops as boolean | undefined },
    /** Daily closes as the broker gives them, before any split it's told about. */
    closes: HISTORY,
    /** Prices for single stocks; the rest get `quote`. */
    quotes: {} as Record<string, { last: number; bid: number | null; ask: number | null; previousClose: number | null }>,
    behave,
    tries: new Map() as Tries,
    timer: { at: null } as ExitTimer,
    pass: (_ms?: number) => { m.now = new Date(m.now.getTime() + (_ms ?? 0)); },
  };
  const broker = new PretendBroker({ clock: () => m.now, quote: async (symbol) => m.quotes[symbol] ?? m.quote, account: async () => m.account, closes: async () => m.closes, behave: (o) => m.behave(o), holdsStops: stops });
  const options = { clock: () => m.now, ceilings: CEILINGS as typeof CEILINGS | null, anyTime: false };
  return { ...m, m, broker, options, run: (db: PrismaClient, using: OrderBroker = broker) => orderPass(db, using, options, m.tries, m.timer) };
}

/** A stock Dawn bought earlier: 4 shares at $20, 6 days ago, with a stop at $19 and a target at $21.50. */
export async function bought(db: PrismaClient, over: Partial<{ symbol: string; quantity: number; filledQty: number; avgFillPrice: number | null; stopCents: number; targetCents: number; startedAt: Date; status: string; finishedAt: Date | null }> = {}) {
  const at = over.startedAt ?? new Date(NOW.getTime() - 6 * 24 * 60 * MINUTE);
  const quantity = over.quantity ?? 4;
  await addHistory(db, over.symbol ?? "TEST");
  return db.order.create({ data: {
    key: `bought-${await db.order.count()}`, symbol: "TEST", side: "buy", quantity, limitCents: 2000, stopCents: 1900, targetCents: 2150, switchId: 0, status: "filled",
    startedAt: at, cancelAfter: at, finishedAt: at, filledQty: quantity, avgFillPrice: 20, ...over,
  } });
}

/** A price with a bid and ask a cent either side. */
export const priced = (last: number) => ({ last, bid: Math.round(last * 100 - 1) / 100, ask: Math.round(last * 100 + 1) / 100, previousClose: 20 });
export const holding = (quantity: number, symbol = "TEST") => ({ symbol, quantity, avgCost: 20, marketValue: quantity * 20 });

export const approveIt = (db: PrismaClient, id: number, now = NOW) => approve(db, id, ORDER, PIN, CEILINGS, now);

/** Saves an approval without the PIN, whose check is slow on purpose. For tests that need hundreds. */
export async function approveFast(db: PrismaClient, id: number, now = NOW) {
  const { symbol } = await db.suggestion.findUniqueOrThrow({ where: { id } });
  const switchId = (await db.killSwitchChange.findFirst({ orderBy: { id: "desc" } }))?.id ?? 0;
  await db.approval.create({ data: { suggestionId: id, decision: "approved", decidedAt: now, expiresAt: new Date("2027-01-05T21:00:00Z"), symbol, ...ORDER, stopCents: 1801, targetCents: 2301, switchId } });
}

export class Crash extends Error {}

/**
 * The same database and broker, but the process "dies" at its nth call: that
 * call fails (before or after doing its work), and so does every later one.
 */
export function dying(db: PrismaClient, broker: OrderBroker, at: number, when: "before" | "after") {
  let calls = 0;
  let dead = false;
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    if (dead) throw new Crash();
    const mine = ++calls === at;
    if (mine && when === "before") { dead = true; throw new Crash(); }
    const value = await work();
    if (mine) { dead = true; throw new Crash(); }
    if (dead) throw new Crash();
    return value;
  };
  const wrap = <C extends object>(client: C): C => new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === "$transaction") return (work: (tx: object) => Promise<unknown>) => step(() => (value as (w: unknown) => Promise<unknown>).call(target, (tx: object) => work(wrap(tx))));
      if (typeof key !== "string" || key.startsWith("$") || typeof value !== "object" || value === null) return value;
      return new Proxy(value, { get: (model, op) => (...args: unknown[]) => step(() => (Reflect.get(model, op) as (...a: unknown[]) => Promise<unknown>).apply(model, args)) });
    },
  });
  const slow = new Proxy(broker, {
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === "function" ? (...args: unknown[]) => step(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)) : value;
    },
  });
  return { db: wrap(db), broker: slow, get calls() { return calls; }, get dead() { return dead; } };
}
