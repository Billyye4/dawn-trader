import { randomUUID } from "node:crypto";
import { z } from "zod";
import { orderSchema, portfolioSchema, quoteSchema, symbolSchema } from "@/lib/ingest/types";

// What Dawn needs from a broker to send an order and follow it. The only one
// that exists is pretend (pretend-broker.ts). Everything a broker returns is
// checked against these shapes before it's used, so an answer Dawn doesn't
// understand is never read as "it went through" or "it didn't".

/** A new order's id. Random, so it never repeats, even after a restored backup starts counting orders again. */
export const orderKey = (): string => randomUUID();

const wholeCents = z.number().int().positive();

interface AnyOrder {
  /** Its own id, from orderKey(). Saved before the order goes out, so a lost one can be found by it. */
  key: string;
  symbol: string;
  /** Whole shares. */
  quantity: number;
}
/** Buys or sells at this price or better, today only. */
export interface LimitOrder extends AnyOrder {
  side: "buy" | "sell";
  type: "limit";
  limitCents: number;
}
/**
 * Waits at the broker until the price falls to `stopCents`, then sells at the
 * best price there is, however low. It stays until it sells or is cancelled.
 */
export interface StopOrder extends AnyOrder {
  side: "sell";
  type: "stop";
  stopCents: number;
}
/** The exact order. Everything Dawn decides to do now is a limit order; only the stop it leaves behind isn't. */
export type OrderToSend = LimitOrder | StopOrder;

/** Both prices of an order, null for the one it doesn't have. */
export const pricesOf = (order: OrderToSend): { limitCents: number | null; stopCents: number | null } =>
  order.type === "stop" ? { limitCents: null, stopCents: order.stopCents } : { limitCents: order.limitCents, stopCents: null };

/** What the broker says it would do with an order, before anything is sent. */
export const previewSchema = z.object({
  symbol: symbolSchema,
  side: z.string(),
  type: z.string(),
  quantity: z.number().finite(),
  limitCents: z.number().finite().nullable(),
  /** The price that triggers a stop; null when it isn't one. */
  stopCents: z.number().finite().nullable().default(null),
  /** Why the broker wouldn't simply place it, or null. Dawn doesn't send such an order. */
  hold: z.object({ rule: z.enum(["tradeApprovals", "warning"]), detail: z.string().min(1).max(300) }).nullable().default(null),
});
export type Preview = z.input<typeof previewSchema>;

/** One order in the account, with what Dawn needs to recognize and follow it. */
export const orderReadingSchema = orderSchema.extend({
  /** What kind of order it is; null when not read. Dawn never sends an "other". */
  type: z.enum(["limit", "stop", "other"]).nullable().default(null),
  /** Whether it stays until it's cancelled, rather than ending at the close; null when not read. */
  untilCancelled: z.boolean().nullable().default(null),
  limitCents: wholeCents.nullable(),
  /** The price that triggers a stop; null when it isn't one, or wasn't given. */
  stopCents: wholeCents.nullable().default(null),
  filledQuantity: z.number().finite().nonnegative(),
  /** Dollars per share; null until something fills. */
  avgFillPrice: z.number().finite().positive().nullable(),
});
export type OrderReading = z.input<typeof orderReadingSchema>;

/** Everything the last check needs, read together. */
export const freshSchema = z.object({
  quote: quoteSchema,
  portfolio: portfolioSchema.extend({ orders: z.array(orderReadingSchema) }),
  /** The broker says this stock can be traded now. */
  tradable: z.boolean(),
  /** This stock's daily closes over the last few weeks, as the broker gives them now: a stock split changes them. */
  closes: z.array(z.object({ ts: z.date(), close: z.number().finite().positive() })),
});
export type Fresh = z.input<typeof freshSchema>;

export const lookSchema = z.object({ orders: z.array(orderReadingSchema), quotes: z.array(quoteSchema) });
export type Look = z.input<typeof lookSchema>;

/**
 * "refused" means the broker clearly said no, so nothing was placed. "not-made"
 * means it's proven that the broker was never asked. Anything
 * unclear must be thrown or left malformed: Dawn then treats the order as
 * unknown and looks for it.
 */
export const placedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted"), brokerId: z.string().min(1).max(100) }),
  z.object({ kind: z.literal("refused") }),
  z.object({ kind: z.literal("not-made") }),
]);
export type Placed = z.infer<typeof placedSchema>;

export interface OrderBroker {
  readonly name: string;
  /** Whether it can hold a stop for Dawn. Without that, Dawn watches every price itself. */
  readonly holdsStops: boolean;
  /** The price, recent closes, account, orders and trade approvals setting, all read now. */
  fresh(symbol: string): Promise<Fresh>;
  preview(order: OrderToSend): Promise<Preview>;
  /** Sends the order. Called once per order, ever. */
  place(order: OrderToSend): Promise<Placed>;
  /** The account's recent orders, and a price for each of these stocks. */
  look(symbols: string[]): Promise<Look>;
  cancel(brokerId: string): Promise<void>;
}

/** The first way a preview differs from the order, or null when it's the same order. */
export function previewDifference(order: OrderToSend, preview: Omit<z.infer<typeof previewSchema>, "hold">): string | null {
  const wanted = { ...order, ...pricesOf(order) };
  for (const field of ["symbol", "side", "type", "quantity", "limitCents", "stopCents"] as const) {
    if (wanted[field] !== preview[field]) return { symbol: "stock", side: "side", type: "order type", quantity: "number of shares", limitCents: "price", stopCents: "stop price" }[field];
  }
  return null;
}
