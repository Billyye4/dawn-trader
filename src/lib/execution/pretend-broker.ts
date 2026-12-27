import type { PortfolioInput, QuoteInput } from "@/lib/ingest/types";
import { NO_SPLIT, type Ratio } from "@/lib/splits/ratio";
import type { DayClose } from "@/lib/splits/store";
import { pricesOf, type Fresh, type Look, type OrderBroker, type OrderReading, type OrderToSend, type Placed, type Preview } from "./broker";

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
  /** Whether a cancel works, is refused, is accepted and then ignored, or comes too late because the order fills first. */
  cancel?: "works" | "fails" | "ignored" | "late";
  /** Changes the preview, to test that Dawn notices. */
  preview?: Partial<Record<keyof Preview, unknown>>;
}

export interface PretendOrder extends OrderReading {
  stopCents: number | null;
  key: string;
  behaviour: Behaviour;
  looks: number;
  /** A stop whose price was reached. From then on it sells at any price. */
  triggered?: boolean;
}

export interface PretendOptions {
  quote: (symbol: string) => Promise<Omit<QuoteInput, "symbol" | "ts"> | null>;
  /** The account before any pretend order. */
  account: () => Promise<Omit<PortfolioInput, "ts" | "orders">>;
  /** Its price history before any split it was told about. Default: none. */
  closes?: (symbol: string) => Promise<DayClose[]>;
  clock?: () => Date;
  behave?: (order: OrderToSend) => Behaviour;
  /** Whether it holds stops. Then it also keeps the shares of an open sale, so it refuses to sell them twice. */
  holdsStops?: boolean;
}

const OPEN = ["queued", "partially_filled"];

const cents = (n: number) => Math.round(n * 100) / 100;

export class PretendBroker implements OrderBroker {
  readonly name = "pretend";
  readonly holdsStops: boolean;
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
    this.holdsStops = options.holdsStops ?? false;
  }

  private behaviour(order: OrderToSend): Behaviour {
    return this.options.behave?.(order) ?? {};
  }

  /** Ends every open stop of a stock without selling, as a broker may for a split or for reasons of its own. */
  dropStops(symbol: string): void {
    for (const o of this.book) if (o.symbol === symbol && o.stopCents !== null && OPEN.includes(o.state)) o.state = o.filledQuantity > 0 ? "partially_filled_rest_cancelled" : "cancelled";
  }

  /**
   * Splits a stock, or shows it only in past prices or only in the share count, as a slow broker might. The test or
   * demo moves the price. Open stops end with it, unless `stops` says it leaves them as they were.
   */
  split(symbol: string, ratio: Ratio, shows: { prices?: boolean; shares?: boolean; stops?: "end" | "stay" } = {}): void {
    if (shows.stops !== "stay") this.dropStops(symbol);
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
      placedAgent: o.placedAgent, agentInitiated: o.agentInitiated, limitCents: o.limitCents, stopCents: o.stopCents, filledQuantity: o.filledQuantity, avgFillPrice: o.avgFillPrice,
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
    const { symbol, side, type, quantity } = order;
    return { symbol, side, type, quantity, ...pricesOf(order), ...(this.behaviour(order).preview as Partial<Preview>) };
  }

  /** Why a broker that holds stops would refuse this sale: the shares are taken, or the stop would sell at once. */
  private async impossible(order: OrderToSend): Promise<boolean> {
    if (!this.holdsStops || order.side !== "sell") return false;
    const taken = this.book.filter((o) => o.symbol === order.symbol && o.side === "sell" && OPEN.includes(o.state)).reduce((n, o) => n + (o.quantity as number) - o.filledQuantity, 0);
    const held = (await this.portfolio()).positions.find((p) => p.symbol === order.symbol)?.quantity ?? 0;
    if (order.quantity > held - taken + 1e-9) return true;
    return order.type === "stop" && Math.round(((await this.options.quote(order.symbol))?.last ?? 0) * 100) <= order.stopCents;
  }

  async place(order: OrderToSend): Promise<Placed> {
    this.placeCalls++;
    const behaviour = this.behaviour(order);
    const booked = behaviour.accept !== "no" && (order.type !== "stop" || this.holdsStops) && !(await this.impossible(order));
    const brokerId = `pretend-${this.book.length + 1}-${order.key}`;
    if (booked) {
      this.book.push({
        key: order.key, behaviour, looks: 0, triggered: false, brokerId, symbol: order.symbol, side: order.side, quantity: order.quantity, ...pricesOf(order),
        state: "queued", createdAt: this.clock(), placedAgent: "agentic", agentInitiated: true, filledQuantity: 0, avgFillPrice: null,
      });
    }
    if (behaviour.answer === "lost") throw new Error("The pretend broker didn't answer.");
    if (behaviour.answer === "garbled") return { kind: "accepted" } as Placed;
    return booked ? { kind: "accepted", brokerId } : { kind: "refused" };
  }

  /** Moves one open order along at the price now. A stop only starts selling once its price is reached. */
  private async advance(o: PretendOrder): Promise<void> {
    const q = await this.options.quote(o.symbol);
    const bid = q?.bid ?? q?.last ?? 0;
    if (o.stopCents !== null) {
      o.triggered ||= Math.round((q?.last ?? Infinity) * 100) <= o.stopCents;
      if (!o.triggered) return;
    } else if (o.side === "sell" && Math.round(bid * 100) < (o.limitCents as number)) return; // a limit sale waits until someone pays at least its price
    const fills = o.behaviour.fills ?? [o.quantity as number];
    const filled = fills[Math.min(o.looks++, fills.length - 1)] ?? 0;
    if (filled > 0 && o.avgFillPrice === null) {
      // A stop takes whatever is paid. The others fill at the limit or better.
      o.avgFillPrice = o.stopCents !== null ? bid : o.side === "sell" ? Math.max((o.limitCents as number) / 100, bid) : Math.min((o.limitCents as number) / 100, q?.ask ?? q?.last ?? Infinity);
    }
    o.filledQuantity = filled;
    o.state = filled >= (o.quantity as number) ? "filled" : filled > 0 ? "partially_filled" : "queued";
  }

  /** The stops as they'd be at the price now, without Dawn asking: a broker sells on its own. */
  async work(): Promise<void> {
    for (const o of this.book) if (o.stopCents !== null && OPEN.includes(o.state)) await this.advance(o);
  }

  async look(symbols: string[]): Promise<Look> {
    for (const o of this.book) if (OPEN.includes(o.state)) await this.advance(o);
    const quotes = (await Promise.all(symbols.map((s) => this.quote(s)))).filter((q) => q !== null);
    return { orders: this.readings(), quotes };
  }

  async cancel(brokerId: string): Promise<void> {
    this.cancelCalls++;
    const order = this.book.find((o) => o.brokerId === brokerId);
    if (!order || order.behaviour.cancel === "fails") throw new Error("The pretend broker couldn't cancel it.");
    if (order.behaviour.cancel === "ignored") return;
    if (order.behaviour.cancel === "late" && OPEN.includes(order.state)) {
      order.avgFillPrice ??= (await this.options.quote(order.symbol))?.bid ?? 0;
      Object.assign(order, { filledQuantity: order.quantity, state: "filled" });
      throw new Error("The pretend broker had already filled it.");
    }
    if (OPEN.includes(order.state)) order.state = order.filledQuantity > 0 ? "partially_filled_rest_cancelled" : "cancelled";
  }
}
