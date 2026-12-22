import type { PrismaClient } from "@/generated/prisma/client";
import { approve } from "@/lib/approvals/store";
import type { OrderBroker } from "@/lib/execution/broker";
import { orderPass } from "@/lib/execution/loop";
import { PretendBroker, type Behaviour } from "@/lib/execution/pretend-broker";
import type { Tries } from "@/lib/execution/send";
import { CEILINGS, NOW, ORDER, PIN } from "./picks";

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

/** A clock, a price and an account the test can change, with a pretend broker on them. */
export function market(behave: (order: { symbol: string }) => Behaviour = () => ({})) {
  const m = {
    now: NOW,
    quote: { last: 20, bid: 19.99 as number | null, ask: 20.01 as number | null, previousClose: 20 as number | null },
    account: { accountValue: 1000, cash: 500, buyingPower: 500, positions: [] as { symbol: string; quantity: number; avgCost: number | null; marketValue: number }[], tradeApprovals: true as boolean | undefined },
    behave,
    tries: new Map() as Tries,
    pass: (_ms?: number) => { m.now = new Date(m.now.getTime() + (_ms ?? 0)); },
  };
  const broker = new PretendBroker({ clock: () => m.now, quote: async () => m.quote, account: async () => m.account, behave: (o) => m.behave(o) });
  const options = { clock: () => m.now, ceilings: CEILINGS as typeof CEILINGS | null, anyTime: false };
  return { ...m, m, broker, options, run: (db: PrismaClient, using: OrderBroker = broker) => orderPass(db, using, options, m.tries) };
}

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
