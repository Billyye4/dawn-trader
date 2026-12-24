import type { PortfolioInput, QuoteInput } from "@/lib/ingest/types";
import { NO_SPLIT, type Ratio } from "@/lib/splits/ratio";
import type { DayClose } from "@/lib/splits/store";
import type { Fresh, Look, OrderBroker, OrderReading, OrderToSend, Placed, Preview } from "./broker";

// A made-up broker, for tests and the demo. It keeps its orders in memory,
// reaches no network and holds no money. It can also misbehave in the ways a
// real one might, so those paths are tested before a real one exists.

export interface Behaviour {
  /** "yes" books the order, "no" clearly refuses it. */
  accept?: "yes" | "no";
  /** What Dawn hears back: the truth, nothing (a timeout), or an answer it can't read. */
  answer?: "clear" | "lost" | "garbled";
  /** Shares filled in total after each look at the account; the last one repeats. Default: all of them at once. */
  fills?: readonly number[];
  /** Whether a cancel works, is refused, or is accepted and then ignored. */
  cancel?: "works" | "fails" | "ignored";
  /** Changes the preview, to test that Dawn notices. */
  preview?: Partial<Record<keyof Preview, unknown>>;
}

export interface PretendOrder extends OrderReading {
  key: string;
  behaviour: Behaviour;
  looks: number;
}

export interface PretendOptions {
  quote: (symbol: string) => Promise<Omit<QuoteInput, "symbol" | "ts"> | null>;
  /** The account before any pretend order. */
  account: () => Promise<Omit<PortfolioInput, "ts" | "orders">>;
  /** Its price history before any split it was told about. Default: none. */
  closes?: (symbol: string) => Promise<DayClose[]>;
  clock?: () => Date;
  behave?: (order: OrderToSend) => Behaviour;
}

const cents = (n: number) => Math.round(n * 100) / 100;

export class PretendBroker implements OrderBroker {
  readonly name = "pretend";
  /** Every order that reached it. Public, so a test can count them. */
  readonly book: PretendOrder[] = [];
  /** Orders in the account that Dawn didn't place. */
  readonly foreign: OrderReading[] = [];
  /** Splits it was told about, and how many orders were placed before each. */
  private readonly splits: { symbol: string; ratio: Ratio; orders: number; prices: boolean; shares: boolean }[] = [];
  placeCalls = 0;
  cancelCalls = 0;
  private readonly clock: () => Date;

  constructor(private readonly options: PretendOptions) {
    this.clock = options.clock ?? (() => new Date());
  }

  private behaviour(order: OrderToSend): Behaviour {
    return this.options.behave?.(order) ?? {};
  }

  /** Splits a stock, or shows it only in past prices or only in the share count, as a slow broker might. The test or demo moves the price. */
  split(symbol: string, ratio: Ratio, shows: { prices?: boolean; shares?: boolean } = {}): void {
    this.splits.push({ symbol, ratio, orders: this.book.length, prices: shows.prices ?? true, shares: shows.shares ?? true });
  }

  /** The part of the last split that was late shows now. */
  catchUp(): void {
    for (const s of this.splits) s.prices = s.shares = true;
  }

  /** New shares for each one bought before the `orders`-th order. */
  private grown(symbol: string, orders: number): number {
    return this.splits.filter((s) => s.symbol === symbol && s.shares && s.orders > orders).reduce((n, s) => (n * s.ratio.num) / s.ratio.den, 1);
  }

  private async closes(symbol: string): Promise<DayClose[]> {
    const { num, den } = this.splits.filter((s) => s.symbol === symbol && s.prices).reduce<Ratio>((r, s) => ({ num: r.num * s.ratio.num, den: r.den * s.ratio.den }), NO_SPLIT);
    return ((await this.options.closes?.(symbol)) ?? []).map((b) => ({ ts: b.ts, close: num === den ? b.close : cents((b.close * den) / num) }));
  }

  private async quote(symbol: string): Promise<QuoteInput | null> {
    const q = await this.options.quote(symbol);
    return q && { ...q, symbol, ts: this.clock() };
  }

  private readings(): OrderReading[] {
    // Only what a broker would show: not the key, nor how this one behaves.
    const shown = this.book.map((o): OrderReading => ({
      brokerId: o.brokerId, symbol: o.symbol, side: o.side, quantity: o.quantity, state: o.state, createdAt: o.createdAt,
      placedAgent: o.placedAgent, agentInitiated: o.agentInitiated, limitCents: o.limitCents, filledQuantity: o.filledQuantity, avgFillPrice: o.avgFillPrice,
    }));
    return [...this.foreign, ...shown].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  private async portfolio(): Promise<Fresh["portfolio"]> {
    const base = await this.options.account();
    // Below zero once sales bring in more than buys cost.
    const spent = this.book.reduce((sum, o) => sum + (o.side === "sell" ? -1 : 1) * o.filledQuantity * (o.avgFillPrice ?? 0), 0);
    const positions: Fresh["portfolio"]["positions"] = [];
    for (const p of base.positions) {
      const by = this.grown(p.symbol, -1);
      const quantity = p.quantity * by;
      positions.push(by === 1 ? { ...p } : { ...p, quantity, avgCost: p.avgCost === null ? null : p.avgCost / by, marketValue: cents(quantity * ((await this.quote(p.symbol))?.last ?? 0)) });
    }
    for (const [i, o] of this.book.entries()) {
      if (o.filledQuantity === 0) continue;
      const price = (await this.quote(o.symbol))?.last ?? o.avgFillPrice ?? 0;
      const held = positions.find((p) => p.symbol === o.symbol);
      const filled = o.filledQuantity * this.grown(o.symbol, i);
      const paid = o.filledQuantity * (o.avgFillPrice ?? 0);
      if (o.side === "sell") {
        if (!held || held.quantity < filled - 1e-9) throw new Error("The pretend broker sold shares it didn't have.");
        held.quantity -= filled;
        held.marketValue = cents(held.quantity * price);
        continue;
      }
      if (!held) {
        positions.push({ symbol: o.symbol, quantity: filled, avgCost: paid / filled, marketValue: cents(filled * price) });
        continue;
      }
      const quantity = held.quantity + filled;
      held.avgCost = held.avgCost === null ? null : (held.avgCost * held.quantity + paid) / quantity;
      held.quantity = quantity;
      held.marketValue = cents(quantity * price);
    }
    const before = base.positions.reduce((sum, p) => sum + p.marketValue, 0);
    const after = positions.reduce((sum, p) => sum + p.marketValue, 0);
    return {
      ...base, ts: this.clock(), positions: positions.filter((p) => p.quantity > 1e-9), orders: this.readings(),
      cash: cents(base.cash - spent), buyingPower: Math.max(0, cents(base.buyingPower - spent)), accountValue: cents(base.accountValue - spent + after - before),
    };
  }

  async fresh(symbol: string): Promise<Fresh> {
    const quote = await this.quote(symbol);
    if (!quote) throw new Error("The pretend broker has no price for this stock.");
    return { quote, portfolio: await this.portfolio(), tradable: true, closes: await this.closes(symbol) };
  }

  async preview(order: OrderToSend): Promise<Preview> {
    const { symbol, side, type, quantity, limitCents } = order;
    return { symbol, side, type, quantity, limitCents, ...(this.behaviour(order).preview as Partial<Preview>) };
  }

  async place(order: OrderToSend): Promise<Placed> {
    this.placeCalls++;
    const behaviour = this.behaviour(order);
    const booked = behaviour.accept !== "no";
    const brokerId = `pretend-${this.book.length + 1}-${order.key}`;
    if (booked) {
      this.book.push({
        key: order.key, behaviour, looks: 0, brokerId, symbol: order.symbol, side: order.side, quantity: order.quantity, limitCents: order.limitCents,
        state: "queued", createdAt: this.clock(), placedAgent: "agentic", agentInitiated: true, filledQuantity: 0, avgFillPrice: null,
      });
    }
    if (behaviour.answer === "lost") throw new Error("The pretend broker didn't answer.");
    if (behaviour.answer === "garbled") return { kind: "accepted" } as Placed;
    return booked ? { kind: "accepted", brokerId } : { kind: "refused" };
  }

  async look(symbols: string[]): Promise<Look> {
    for (const o of this.book) {
      if (o.state !== "queued" && o.state !== "partially_filled") continue;
      const q = await this.options.quote(o.symbol);
      const bid = q?.bid ?? q?.last ?? 0;
      // A limit sale waits until someone pays at least its price.
      if (o.side === "sell" && Math.round(bid * 100) < (o.limitCents as number)) continue;
      const fills = o.behaviour.fills ?? [o.quantity as number];
      const filled = fills[Math.min(o.looks++, fills.length - 1)] ?? 0;
      if (filled > 0 && o.avgFillPrice === null) {
        // Both sides fill at the limit or better.
        o.avgFillPrice = o.side === "sell" ? Math.max((o.limitCents as number) / 100, bid) : Math.min((o.limitCents as number) / 100, q?.ask ?? q?.last ?? Infinity);
      }
      o.filledQuantity = filled;
      o.state = filled >= (o.quantity as number) ? "filled" : filled > 0 ? "partially_filled" : "queued";
    }
    const quotes = (await Promise.all(symbols.map((s) => this.quote(s)))).filter((q) => q !== null);
    return { orders: this.readings(), quotes };
  }

  async cancel(brokerId: string): Promise<void> {
    this.cancelCalls++;
    const order = this.book.find((o) => o.brokerId === brokerId);
    if (!order || order.behaviour.cancel === "fails") throw new Error("The pretend broker couldn't cancel it.");
    if (order.behaviour.cancel === "ignored") return;
    if (order.state === "queued" || order.state === "partially_filled") order.state = order.filledQuantity > 0 ? "partially_filled_rest_cancelled" : "cancelled";
  }
}
