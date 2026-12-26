import type { PrismaClient } from "@/generated/prisma/client";
import type { OrderBroker, OrderToSend } from "@/lib/execution/broker";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { holding, market, priced, SECOND } from "./broker";

/** A market whose broker holds stops, where Dawn holds `held` shares of TEST at this price. */
export function stopMarket(db: PrismaClient, last = 20, { held = 4, behave }: { held?: number; behave?: (o: OrderToSend) => Behaviour } = {}) {
  const m = market(behave, { stops: true });
  const at = (price: number) => { m.m.quote = priced(price); };
  at(last);
  m.m.account.positions = held > 0 ? [holding(held)] : [];
  const next = async (ms = 30 * SECOND) => { m.m.pass(ms); return m.run(db); };
  const passes = async (n: number, ms = 30 * SECOND) => { for (let i = 0; i < n; i++) await next(ms); };
  return { ...m, at, next, passes };
}
export type StopMarket = ReturnType<typeof stopMarket>;

export const isOpen = (o: { state: string }) => o.state === "queued" || o.state === "partially_filled";
/** Shares the broker sold, and those it has offers out for. */
export const sold = (m: StopMarket) => m.broker.book.filter((o) => o.side === "sell").reduce((n, o) => n + o.filledQuantity, 0);
export const offers = (m: StopMarket) => m.broker.book.filter((o) => o.side === "sell" && isOpen(o));

/** The same broker, writing down what it's asked. `before` runs right before each call. */
export function noted(broker: OrderBroker, before: (call: string) => unknown = () => undefined) {
  const asked: string[] = [];
  const using = new Proxy(broker, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => { asked.push(String(key)); await before(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    },
  });
  return { asked, using };
}

/** The same broker, with one kind of answer changed. */
export const answering = (broker: OrderBroker, call: string, change: (answer: never) => unknown): OrderBroker => new Proxy(broker, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => { const answer = await (value as (...a: unknown[]) => Promise<never>).apply(target, args); return key === call ? change(answer) : answer; };
  },
});
