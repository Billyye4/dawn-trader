import { z } from "zod";
import type { BarInput, EarningsEventInput, OrderInput, PositionInput, QuoteInput } from "@/lib/ingest/types";
import type { OrderReading } from "@/lib/execution/broker";
import { parsedOrRaw } from "./shape";

// Parsers for Robinhood MCP responses, as recorded by the probe on 2026-12-04.
// Each tool returns JSON text shaped { data: ..., guide: string }; `guide` is
// advice for the model and is ignored here. Numbers arrive as strings.
//
// Every parser validates with zod and throws on anything unexpected, so a
// change on Robinhood's side stops ingest instead of writing wrong numbers.

export class ResponseError extends Error {
  constructor(tool: string, problem: string) {
    super(`${tool}: ${problem}`);
    this.name = "ResponseError";
  }
}

/** A decimal number sent as a string, e.g. "512.340000". */
export const num = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === "number" ? v : v.trim() === "" ? NaN : Number(v)))
  .pipe(z.number().finite());

/** Like num, but empty, null, or zero becomes null (Robinhood sends 0 for a missing bid). */
const optionalPrice = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
  .pipe(z.number().finite().nullable())
  .transform((v) => (v === 0 ? null : v));

const isoTime = z.string().transform((s, ctx) => {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    ctx.addIssue({ code: "custom", message: `not a time: ${s.slice(0, 40)}` });
    return z.NEVER;
  }
  return d;
});

/** The text of a tool response. The CLI hands over either the text itself or a list with one text block. */
export function responseText(response: unknown): string | null {
  if (typeof response === "string") return response;
  const block = z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).safeParse(response);
  return block.success ? block.data[0].text : null;
}

/** Parses the JSON text of a tool response and validates its `data` part. */
export function parse<T extends z.ZodType>(tool: string, response: unknown, data: T): z.infer<T> {
  const text = responseText(response);
  if (text === null) throw new ResponseError(tool, "response is not text");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Errors come back as plain text. Keep only the start: it never holds data.
    throw new ResponseError(tool, `not JSON: ${text.slice(0, 160)}`);
  }
  const result = z.object({ data: z.unknown() }).safeParse(json);
  const inner = result.success ? data.safeParse(result.data.data) : null;
  if (!inner?.success) {
    const issue = inner ? inner.error.issues[0] : { path: [], message: "no data field" };
    throw new ResponseError(tool, `unexpected shape at ${["data", ...issue.path].join(".")}: ${issue.message}`);
  }
  return inner.data as z.infer<T>;
}

// get_accounts ------------------------------------------------------------

const accountsData = z.object({
  accounts: z.array(
    z.object({
      account_number: z.string().min(1),
      agentic_allowed: z.boolean(),
      deactivated: z.boolean().optional(),
      state: z.string().optional(),
    }),
  ),
});

/**
 * The account number of the one account this agent may trade. Robinhood says
 * there is exactly one; anything else is an error rather than a guess.
 * The number is used as a tool argument only: never stored or logged.
 */
export function agenticAccountNumber(response: unknown): string {
  const { accounts } = parse("get_accounts", response, accountsData);
  const usable = accounts.filter((a) => a.agentic_allowed && !a.deactivated && (a.state ?? "active") === "active");
  if (usable.length !== 1) {
    throw new ResponseError("get_accounts", `expected one active agentic account, found ${usable.length}`);
  }
  return usable[0].account_number;
}

// get_portfolio -----------------------------------------------------------

const portfolioData = z.object({
  total_value: num,
  cash: num,
  buying_power: z.object({ buying_power: num }),
});

export function parsePortfolio(response: unknown): { accountValue: number; cash: number; buyingPower: number } {
  const p = parse("get_portfolio", response, portfolioData);
  return { accountValue: p.total_value, cash: p.cash, buyingPower: p.buying_power.buying_power };
}

// get_equity_positions ----------------------------------------------------

// The probe's account held nothing, so these fields come from Robinhood's
// guide text (symbol, quantity, average_buy_price, type). Anything that doesn't
// match fails loudly; check the first real position against this.
const positionsData = z.object({
  positions: z.array(
    z.object({
      symbol: z.string().min(1),
      quantity: num,
      average_buy_price: optionalPrice,
      type: z.string().optional(),
    }),
  ),
});

/** Long positions without market value; the provider prices them from quotes. */
export function parsePositions(response: unknown): Omit<PositionInput, "marketValue">[] {
  const { positions } = parse("get_equity_positions", response, positionsData);
  const short = positions.find((p) => p.type !== undefined && p.type !== "long");
  if (short) throw new ResponseError("get_equity_positions", `position type "${short.type}" isn't supported`);
  return positions
    .filter((p) => p.quantity > 0)
    .map((p) => ({ symbol: p.symbol, quantity: p.quantity, avgCost: p.average_buy_price }));
}

// get_equity_orders -------------------------------------------------------

// Fields as recorded by the probe on 2026-12-19, from an account with past
// orders. Robinhood lists the newest first; a non-empty `next` means older
// pages exist. Dawn reads only the first page: new orders are always on it.
const orderData = z.object({
  id: z.string().min(1),
  ref_id: z.string().nullable().optional(),
  symbol: z.string().min(1),
  side: z.string(),
  state: z.string().min(1),
  // Null for dollar-based orders until shares are known.
  quantity: optionalPrice,
  created_at: isoTime,
  placed_agent: z.string().nullable().optional(),
  agent_initiated: z.boolean().nullable().optional(),
});
const ordersData = z.object({ orders: z.array(orderData) });

function orderInput(o: z.infer<typeof orderData>): OrderInput {
  const side = o.side.toLowerCase();
  if (side !== "buy" && side !== "sell") throw new ResponseError("get_equity_orders", `order side "${o.side.slice(0, 20)}" isn't supported`);
  return {
    brokerId: o.id,
    symbol: o.symbol.toUpperCase(),
    side,
    quantity: o.quantity,
    state: o.state,
    createdAt: o.created_at,
    placedAgent: o.placed_agent || null,
    agentInitiated: o.agent_initiated ?? null,
    refId: o.ref_id || null,
  };
}

/**
 * The account's equity orders, for the unknown-order check. Account numbers,
 * prices, fees and executions are dropped: Dawn only needs to know an order exists.
 */
export function parseOrders(response: unknown): OrderInput[] {
  return parse("get_equity_orders", response, ordersData).orders.map(orderInput);
}

const readingData = z.object({
  orders: z.array(
    orderData.extend({
      type: z.string(),
      trigger: z.string().nullable().optional(),
      price: optionalPrice,
      stop_price: optionalPrice,
      cumulative_quantity: num,
      average_price: optionalPrice,
      time_in_force: z.string().nullable().optional(),
    }),
  ),
});

/** Whole cents, or null for a price that isn't: Dawn never sends one of those. */
const toCents = (price: number | null): number | null => {
  const cents = price === null ? 0 : Math.round(price * 100);
  return price !== null && cents > 0 && Math.abs(price * 100 - cents) < 1e-6 ? cents : null;
};

/** Robinhood says "market" with trigger "stop" for a stop market order; its order tools say "stop_market". */
function kindOf(type: string, trigger: string): "limit" | "stop" | "other" {
  const stops = trigger === "stop" || type.startsWith("stop");
  if (type === "limit" && !stops) return "limit";
  return stops && (type === "market" || type === "stop_market") ? "stop" : "other";
}

/** The same orders with what Dawn needs to recognize and follow its own. */
export function parseOrderReadings(response: unknown): OrderReading[] {
  return parse("get_equity_orders", response, readingData).orders.map((o) => {
    const type = kindOf(o.type.toLowerCase(), (o.trigger ?? "").toLowerCase());
    const lasts = o.time_in_force?.toLowerCase();
    return {
      ...orderInput(o),
      type,
      // A stop market order has no limit, whatever Robinhood puts there.
      limitCents: type === "stop" ? null : toCents(o.price),
      stopCents: toCents(o.stop_price),
      untilCancelled: lasts ? lasts === "gtc" : null,
      filledQuantity: o.cumulative_quantity,
      avgFillPrice: o.average_price,
    };
  });
}

// get_equity_tradability --------------------------------------------------

const tradableData = z.object({
  results: z.array(
    z.looseObject({
      symbol: z.string(),
      state: z.string(),
      tradeable: z.boolean(),
      account_type_tradabilities: z.array(z.object({ account_type_tradability: z.string() })),
    }),
  ),
});

/**
 * Whether this account can trade the stock in regular hours, by the rules in
 * Robinhood's own guide text (read 2026-12-27). Only a clear yes is one.
 */
export function parseTradable(response: unknown, symbol: string): boolean {
  const rows = parse("get_equity_tradability", response, tradableData).results.filter((r) => r.symbol === symbol);
  return rows.length > 0 && rows.every((r) =>
    r.tradeable && r.state === "active"
    // Asked for one account, so every entry is about it. With none, Robinhood says to go by the two above.
    && r.account_type_tradabilities.every((a) => a.account_type_tradability === "tradable")
    && !halted(r));
}

/** Robinhood names halts in internal_halt_* fields. Their values haven't been seen, so any that isn't empty counts, whichever session it's for. */
function halted(row: Record<string, unknown>): boolean {
  return Object.entries(row).some(([key, v]) => key.startsWith("internal_halt") && v !== null && v !== false && v !== "" && !(Array.isArray(v) && v.length === 0));
}

// get_trade_approval_setting ----------------------------------------------

const approvalSettingData = z.object({
  setting: z.object({ human_must_approve_trades: z.boolean() }),
});

/** Whether Robinhood holds the agent's orders for your approval in its app. The account number in the response is dropped. */
export function parseTradeApprovals(response: unknown): boolean {
  return parse("get_trade_approval_setting", response, approvalSettingData).setting.human_must_approve_trades;
}

// get_equity_quotes -------------------------------------------------------

const quotesData = z.object({
  results: z.array(
    z.object({
      symbol: z.string(),
      quote: z
        .object({
          symbol: z.string(),
          last_trade_price: optionalPrice,
          venue_last_trade_time: isoTime.nullable().optional(),
          last_non_reg_trade_price: optionalPrice,
          venue_last_non_reg_trade_time: isoTime.nullable().optional(),
          previous_close: optionalPrice,
          adjusted_previous_close: optionalPrice,
          bid_price: optionalPrice,
          ask_price: optionalPrice,
          has_traded: z.boolean().optional(),
          state: z.string().optional(),
        })
        .nullable()
        .optional(),
      close: z.object({ price: optionalPrice }).nullable().optional(),
    }),
  ),
});

/** At most 20 symbols per get_equity_quotes call. */
export const QUOTE_BATCH = 20;

/** At most 75 symbols per get_equity_historicals call. */
export const MAX_BARS_SYMBOLS = 75;
/** Candles to ask for at once: about what one answer held in the check of 2026-12-23. */
const MAX_BARS = 12_650;
const TRADING_DAYS_A_YEAR = 252;

/** Symbols per daily-bars request reaching `days` back: all of them for two weeks, 10 for five years. */
export function barsBatch(days: number): number {
  const each = Math.max(1, Math.ceil((days * TRADING_DAYS_A_YEAR) / 365));
  return Math.max(1, Math.min(MAX_BARS_SYMBOLS, Math.floor(MAX_BARS / each)));
}

/**
 * Quotes in Dawn's shape. The price is whichever of the regular-hours and
 * extended-hours last trades is more recent, with that trade's time as `ts`,
 * as Robinhood's guide says. Symbols with no trade or a non-active state are
 * left out, and ingest reports them as having no quote.
 */
export function parseQuotes(response: unknown): QuoteInput[] {
  const { results } = parse("get_equity_quotes", response, quotesData);
  const out: QuoteInput[] = [];
  for (const r of results) {
    const q = r.quote;
    if (!q || q.has_traded === false || (q.state !== undefined && q.state !== "active")) continue;
    const reg = q.last_trade_price !== null && q.venue_last_trade_time ? { p: q.last_trade_price, t: q.venue_last_trade_time } : null;
    const ext =
      q.last_non_reg_trade_price !== null && q.venue_last_non_reg_trade_time
        ? { p: q.last_non_reg_trade_price, t: q.venue_last_non_reg_trade_time }
        : null;
    const last = reg && ext ? (ext.t > reg.t ? ext : reg) : (reg ?? ext);
    if (!last) continue;
    out.push({
      symbol: r.symbol,
      ts: last.t,
      last: last.p,
      bid: q.bid_price,
      ask: q.ask_price,
      previousClose: r.close?.price ?? q.previous_close,
    });
  }
  return out;
}

// get_equity_historicals --------------------------------------------------

const historicalsData = z.object({
  results: z.array(
    z.object({
      symbol: z.string(),
      interval: z.string(),
      bars: z.array(
        z.object({
          begins_at: isoTime,
          open_price: num,
          high_price: num,
          low_price: num,
          close_price: num,
          volume: num,
          interpolated: z.boolean().optional(),
        }),
      ),
    }),
  ),
});

/** A candle of any length; `ts` is when it starts. */
export type Candle = Omit<BarInput, "interval">;

/** Candles of one length, skipping gap-fill ones (Robinhood's guide says they carry no information). */
export function parseCandles(response: unknown, interval: string): Candle[] {
  const { results } = parse("get_equity_historicals", response, historicalsData);
  return results.flatMap((r) => {
    if (r.interval !== interval) throw new ResponseError("get_equity_historicals", `asked for ${interval === "day" ? "daily" : interval} bars, got "${r.interval}"`);
    return r.bars
      .filter((b) => !b.interpolated)
      .map((b) => ({
        symbol: r.symbol,
        ts: b.begins_at,
        open: b.open_price,
        high: b.high_price,
        low: b.low_price,
        close: b.close_price,
        volume: b.volume,
      }));
  });
}

/** Whether a parsed answer says there's more to fetch, so some of it is missing. */
export function wasCutShort(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(wasCutShort);
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([k, v]) => (k === "next_end_time" && Boolean(v)) || wasCutShort(v));
}

/** Daily bars. An answer Robinhood cut short is refused, since half a history looks like a whole one. */
export function parseDailyBars(response: unknown): BarInput[] {
  if (wasCutShort(parsedOrRaw(response))) throw new ResponseError("get_equity_historicals", "the answer was cut short");
  return parseCandles(response, "day").map((b) => ({ ...b, interval: "day" }));
}

// get_earnings_calendar ---------------------------------------------------

// Checked against a real response from the probe (2026-12-20): data.results[]
// of { symbol, year, quarter, eps: { estimate, actual }, report: { date,
// timing, verified } }. next_start_date appears only when a window runs past 31
// days. An unexpected symbol or report fails loudly, which blocks entries
// rather than reading a date wrong. The year, quarter and eps are only shown,
// so an odd one becomes unknown (null) and never costs Dawn the date.
const earningsData = z.object({
  results: z.array(
    z.object({
      symbol: z.string().min(1),
      year: z.unknown().optional(),
      quarter: z.unknown().optional(),
      eps: z.unknown().optional(),
      report: z
        .object({
          date: z.string().nullable().optional(),
          timing: z.string().nullable().optional(),
          verified: z.boolean().nullable().optional(),
        })
        .nullable()
        .optional(),
    }),
  ),
  next_start_date: z.string().nullable().optional(),
});

/** A plain decimal, sent as text or a number; anything else is null, never an error. */
function decimalOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(value.trim()) ? Number(value) : null;
}

export interface ParsedEarnings {
  events: EarningsEventInput[];
  /** Set when the window was cut short: the first date the response doesn't cover. */
  nextStartDate: string | null;
}

/**
 * Report events in Dawn's shape. An event without a date says nothing about
 * when the company reports, so it's dropped; ingest then validates each date.
 */
export function parseEarningsCalendar(response: unknown): ParsedEarnings {
  const { results, next_start_date } = parse("get_earnings_calendar", response, earningsData);
  const events = results.flatMap((r): ParsedEarnings["events"] => {
    const date = r.report?.date;
    if (!date) return [];
    const timing = r.report?.timing?.toLowerCase();
    const eps = typeof r.eps === "object" ? (r.eps as { estimate?: unknown; actual?: unknown } | null) : null;
    return [{
      symbol: r.symbol.toUpperCase(),
      reportDate: date.slice(0, 10),
      timing: timing === "am" || timing === "pm" ? timing : null,
      verified: r.report?.verified ?? null,
      fiscalYear: decimalOrNull(r.year),
      fiscalQuarter: decimalOrNull(r.quarter),
      epsEstimate: decimalOrNull(eps?.estimate),
      epsActual: decimalOrNull(eps?.actual),
    }];
  });
  return { events, nextStartDate: next_start_date ? next_start_date.slice(0, 10) : null };
}
