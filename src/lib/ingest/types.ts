import { z } from "zod";
import type { CliUsage } from "@/lib/claude-usage/read";
import { isEtDate } from "@/lib/et-date";

// The shapes every MarketDataProvider must return. A provider maps its own raw
// responses into these; ingest validates them again before anything is written,
// so a provider bug can't put a broken bar in the database.

export const symbolSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9.]{0,9}$/, "not a ticker symbol");

const price = z.number().finite().positive();

const candleShape = { symbol: symbolSchema, ts: z.date(), open: price, high: price, low: price, close: price, volume: z.number().finite().nonnegative() };
type Prices = { open: number; high: number; low: number; close: number };
const highIsHighest = (b: Prices) => b.high >= Math.max(b.open, b.close, b.low);
const HIGH = { message: "high is below open, close, or low" };
const lowIsLowest = (b: Prices) => b.low <= Math.min(b.open, b.close);
const LOW = { message: "low is above open or close" };

export const barSchema = z
  .object({ ...candleShape, interval: z.literal("day") })
  .refine(highIsHighest, HIGH)
  .refine(lowIsLowest, LOW)
  .refine((b) => b.ts.getUTCHours() === 0 && b.ts.getUTCMinutes() === 0, {
    message: "daily bar must start at 00:00 UTC",
  });

/** A 15-minute candle for the 1D chart. */
export const quarterHourSchema = z
  .object(candleShape)
  .refine(highIsHighest, HIGH)
  .refine(lowIsLowest, LOW)
  .refine((b) => b.ts.getTime() % (15 * 60_000) === 0, { message: "candle doesn't start on a quarter hour" });

export const quoteSchema = z
  .object({
    symbol: symbolSchema,
    ts: z.date(),
    last: price,
    bid: price.nullable(),
    ask: price.nullable(),
    previousClose: price.nullable(),
  })
  .refine((q) => q.bid === null || q.ask === null || q.bid <= q.ask, {
    message: "bid is above ask",
  });

export const positionSchema = z.object({
  symbol: symbolSchema,
  quantity: z.number().finite().positive(),
  avgCost: z.number().finite().nonnegative().nullable(),
  marketValue: z.number().finite().nonnegative(),
});

/** An equity order in the agentic account, for the unknown-order check. */
export const orderSchema = z.object({
  brokerId: z.string().min(1).max(100),
  symbol: symbolSchema,
  side: z.enum(["buy", "sell"]),
  quantity: z.number().finite().positive().nullable(),
  state: z.string().min(1).max(40),
  createdAt: z.date(),
  /** Robinhood's placed_agent: "user" or the agent's name. */
  placedAgent: z.string().min(1).max(60).nullable(),
  /** Whether an agent started the order, even if you approved it in the app. */
  agentInitiated: z.boolean().nullable(),
  /** The id its sender gave it (Robinhood's ref_id). Dawn gives each order its own, so it knows them again. Null when not read. */
  refId: z.string().min(1).max(100).nullable().optional(),
});

export const portfolioSchema = z.object({
  ts: z.date(),
  accountValue: z.number().finite().nonnegative(),
  cash: z.number().finite(),
  buyingPower: z.number().finite().nonnegative(),
  positions: z.array(positionSchema),
  /** The account's recent equity orders; absent when the provider doesn't read them. */
  orders: z.array(orderSchema).optional(),
  /** Robinhood's trade approvals setting; absent when not read. */
  tradeApprovals: z.boolean().optional(),
});

/** A calendar date in US Eastern time, YYYY-MM-DD, that really exists. */
export const etDateSchema = z.string().refine(isEtDate, { message: "not a real YYYY-MM-DD date" });

/** No company's profit per share is near this; past it, the number is a mistake. */
const EPS_LIMIT = 1_000_000;
// The checklist's earnings-date rule needs the date, so an odd result must never
// cost Dawn the row: anything unusable is stored as unknown instead.
const eps = z.number().finite().min(-EPS_LIMIT).max(EPS_LIMIT).nullable().default(null).catch(null);
const fiscal = (min: number, max: number) => z.number().int().min(min).max(max).nullable().default(null).catch(null);

/** One scheduled or past earnings report. */
export const earningsEventSchema = z.object({
  symbol: symbolSchema,
  reportDate: etDateSchema,
  /** "am" reports before the open, "pm" after the close; null when not announced. */
  timing: z.enum(["am", "pm"]).nullable(),
  /** Whether the company has confirmed the date. */
  verified: z.boolean().nullable(),
  fiscalYear: fiscal(1990, 2100),
  fiscalQuarter: fiscal(1, 4),
  /** Profit per share analysts expected, in dollars. */
  epsEstimate: eps,
  /** Profit per share the company reported; null until it's known. */
  epsActual: eps,
});

/**
 * Every report for the asked symbols between `from` and `through` (ET dates,
 * inclusive). A symbol with no event in that span has no report in it.
 * `through` may be earlier than asked when the provider returned less.
 */
export interface EarningsCalendar {
  from: string;
  through: string;
  events: EarningsEventInput[];
}

export type BarInput = z.infer<typeof barSchema>;
export type QuarterHourInput = z.infer<typeof quarterHourSchema>;
export type EarningsEventInput = z.infer<typeof earningsEventSchema>;
export type QuoteInput = z.infer<typeof quoteSchema>;
export type PositionInput = z.infer<typeof positionSchema>;
export type OrderInput = z.infer<typeof orderSchema>;
export type PortfolioInput = z.infer<typeof portfolioSchema>;

export interface DateRange {
  from: Date;
  to: Date;
}

/** What came back for the 15-minute candles that went along with a quotes run. */
export interface CandleAnswer {
  candles: QuarterHourInput[];
  /** Why some or all are missing, in plain words; empty when nothing went wrong. */
  problems: string[];
}

/**
 * Where market data comes from. The Robinhood implementation goes through the
 * local Claude CLI; the fake one is for tests and demo mode. A plain market data
 * API could back up price history behind this same interface.
 */
export interface MarketDataProvider {
  readonly name: string;
  getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]>;
  getQuotes(symbols: string[]): Promise<QuoteInput[]>;
  getPortfolio(): Promise<PortfolioInput>;
  /**
   * Earnings reports for these symbols between two ET dates, inclusive. Optional:
   * without it the earnings job fails, and the checklist blocks every entry.
   */
  getEarnings?(symbols: string[], window: { from: string; through: string }): Promise<EarningsCalendar>;
  /** Claude usage since the last call, in dollars, for providers that use the CLI. */
  drainCost?(): number | null;
  /** Claude tokens and plan limits reported since the last call, for the same providers. */
  drainUsage?(): CliUsage;
  /**
   * The next getQuotes call also fetches the portfolio, for the getPortfolio
   * call that follows it, so both come from one Claude CLI run. Providers
   * without a per-call cost can leave this out.
   */
  combineNextQuotesWithPortfolio?(): void;
  /**
   * The next getQuotes call also asks for these symbols' 15-minute candles
   * between two moments, in the same CLI run; null asks for none. It can't
   * fail the quotes: whatever came back is in takeCandles.
   */
  candlesWithNextQuotes?(symbols: string[], window: DateRange | null): void;
  /** What the last getQuotes call got for its candles, once; null when it asked for none or failed itself. */
  takeCandles?(): CandleAnswer | null;
}
