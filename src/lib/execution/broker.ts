import { z } from "zod";
import { orderSchema, portfolioSchema, quoteSchema, symbolSchema } from "@/lib/ingest/types";

// What Dawn needs from a broker to send an order and follow it. The only one
// that exists is pretend (pretend-broker.ts). Everything a broker returns is
// checked against these shapes before it's used, so an answer Dawn doesn't
// understand is never read as "it went through" or "it didn't".

const wholeCents = z.number().int().positive();

/** The exact order. Always a limit order, in whole shares, for the day. */
export interface OrderToSend {
  /** The same for every try at this order. */
  key: string;
  symbol: string;
  side: "buy" | "sell";
  type: "limit";
  quantity: number;
  limitCents: number;
}

/** What the broker says it would do with an order, before anything is sent. */
export const previewSchema = z.object({
  symbol: symbolSchema,
  side: z.string(),
  type: z.string(),
  quantity: z.number().finite(),
  limitCents: z.number().finite(),
});
export type Preview = z.infer<typeof previewSchema>;

/** One order in the account, with what Dawn needs to recognize and follow it. */
export const orderReadingSchema = orderSchema.extend({
  limitCents: wholeCents.nullable(),
  filledQuantity: z.number().finite().nonnegative(),
  /** Dollars per share; null until something fills. */
  avgFillPrice: z.number().finite().positive().nullable(),
});
export type OrderReading = z.infer<typeof orderReadingSchema>;

/** Everything the last check needs, read together. */
export const freshSchema = z.object({
  quote: quoteSchema,
  portfolio: portfolioSchema.extend({ orders: z.array(orderReadingSchema) }),
  /** The broker says this stock can be traded now. */
  tradable: z.boolean(),
  /** This stock's daily closes over the last few weeks, as the broker gives them now: a stock split changes them. */
  closes: z.array(z.object({ ts: z.date(), close: z.number().finite().positive() })),
});
export type Fresh = z.infer<typeof freshSchema>;

export const lookSchema = z.object({ orders: z.array(orderReadingSchema), quotes: z.array(quoteSchema) });
export type Look = z.infer<typeof lookSchema>;

/**
 * "refused" means the broker clearly said no, so nothing was placed. Anything
 * unclear must be thrown or left malformed: Dawn then treats the order as
 * unknown and looks for it.
 */
export const placedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted"), brokerId: z.string().min(1).max(100) }),
  z.object({ kind: z.literal("refused") }),
]);
export type Placed = z.infer<typeof placedSchema>;

export interface OrderBroker {
  readonly name: string;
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
export function previewDifference(order: OrderToSend, preview: Preview): string | null {
  for (const field of ["symbol", "side", "type", "quantity", "limitCents"] as const) {
    if (order[field] !== preview[field]) return { symbol: "stock", side: "side", type: "order type", quantity: "number of shares", limitCents: "price" }[field];
  }
  return null;
}
