import { z } from "zod";
import type { Fresh, Look, OrderBroker, OrderToSend, Placed, Preview } from "@/lib/execution/broker";
import { brokerMeaning } from "@/lib/execution/state";
import { addDays, etDate } from "@/lib/et-date";
import type { PositionInput, QuoteInput } from "@/lib/ingest/types";
import { accountCalls, accountResponses, ordersCall, quoteCalls, valued } from "./account";
import { bridgeOrder, bridgeRead, type BridgeCall, type BridgeOptions, type OrderCall } from "./cli-bridge";
import { dailyBarsCall } from "./requests";
import { agenticAccountNumber, num, parse, parseDailyBars, parseOrderReadings, parsePortfolio, parsePositions, parseQuotes, parseTradable, parseTradeApprovals, ResponseError, responseText } from "./robinhood";

// Robinhood behind the same interface as the pretend broker.
//
// NOT CONNECTED. Only the tests and the preview command (order-rehearsal.ts) may
// use this file, and tests/robinhood-orders.test.ts fails if anything else does. What has to be seen on
// a real order first is listed in ARCHITECTURE.md, "Before a real order".
//
// The inputs come from the tools' own descriptions (read 2026-12-25). The
// answers aren't documented. A preview's was seen on a real account on
// 2026-12-31; the others are pieced together from public reports. So each one
// has to match what Dawn asked for. Anything else is thrown, which the order
// code reads as "unknown", never as yes or no.

/** Reads are asked again once if a call is missing, and both tries have to fit in a minute. */
const READ_MS = 25_000;
/** Enough past days to compare with the closes Dawn stored (splits/store.ts). */
const PAST_DAYS = 35;

type Read = typeof bridgeRead;
type Send = typeof bridgeOrder;

const dollars = (cents: number) => (cents / 100).toFixed(2);
const wholeAbove0 = z.number().int().positive().max(1_000_000_000);

/** The exact inputs of an order, for the preview and the order itself. Nothing is left to a default. */
export function orderInput(account_number: string, order: OrderToSend): Record<string, string> {
  wholeAbove0.parse(order.quantity);
  const price = wholeAbove0.parse(order.type === "stop" ? order.stopCents : order.limitCents);
  const common = { account_number, symbol: order.symbol, side: order.side, quantity: String(order.quantity), market_hours: "regular_hours" };
  return order.type === "stop"
    // "gtc": left out, Robinhood would end the stop at the close.
    ? { ...common, type: "stop_market", stop_price: dollars(price), time_in_force: "gtc" }
    : { ...common, type: "limit", limit_price: dollars(price), time_in_force: "gfd" };
}

const previewData = z.record(z.string(), z.unknown());
const text = (v: unknown) => (typeof v === "string" ? v : "");
/** NaN for anything that isn't a number, which previewSchema then refuses. */
const number = (v: unknown) => { const n = num.safeParse(v); return n.success ? n.data : NaN; };
const price = (v: unknown) => (v === null || v === undefined || v === "" ? null : Math.round(number(v) * 1e6) / 1e4);

/** Robinhood's name for a warning, if it looks like one. Its text is never shown or stored. */
function warningName(checks: object): string {
  const name = (checks as { alertType?: unknown }).alertType;
  return typeof name === "string" && /^[A-Z][A-Z_]{1,59}$/.test(name) ? ` (${name})` : "";
}

/** Robinhood's reason when it wants your approval because of your own trade approvals setting. */
const BY_SETTING = "account_setting";

/** Why Dawn shouldn't send this order after its preview, or null. Every warning counts until one is known to be harmless. */
function holdFor(data: Record<string, unknown>): Preview["hold"] {
  const approval = data.customer_approval_required;
  const checks = data.order_checks;
  if (approval === true) {
    // It can want your approval and have a warning at once. Turning approvals off wouldn't settle the warning, so both are said.
    const also = typeof checks === "object" && checks !== null && Object.keys(checks).length > 0 ? ` It also has a warning about it${warningName(checks)}.` : "";
    const reason = data.customer_approval_required_reason ?? BY_SETTING;
    const next = reason === BY_SETTING ? "Turn trade approvals off in its app, or place it there yourself." : "The reason isn't your trade approvals setting, so look in its app.";
    return { rule: "tradeApprovals", detail: `Robinhood wants your approval for this order, so Dawn didn't send it. ${next}${also}` };
  }
  if (approval !== false) return { rule: "tradeApprovals", detail: "Robinhood didn't say whether this order needs your approval, so Dawn didn't send it." };
  if (typeof checks !== "object" || checks === null) return { rule: "warning", detail: "Robinhood didn't say whether it has a warning about this order, so Dawn didn't send it." };
  if (Object.keys(checks).length === 0) return null;
  return { rule: "warning", detail: `Robinhood has a warning about this order${warningName(checks)}, so Dawn didn't send it.` };
}

/** What Robinhood would do with the order, in Dawn's words. A field that's missing or odd never matches the order. */
export function readPreview(response: unknown, order: OrderToSend): Preview {
  const data = parse("review_equity_order", response, previewData);
  const wanted = orderInput("", order);
  const type = text(data.type) === wanted.type ? order.type : text(data.type);
  // How long it stays open, and when it trades, are part of what kind of order it is.
  // Robinhood's previews don't repeat either one (seen 2026-12-31), so the order list is where a stop that ends today is caught.
  const other = (["time_in_force", "market_hours"] as const).find((k) => data[k] !== undefined && data[k] !== null && data[k] !== wanted[k]);
  return {
    symbol: text(data.symbol), side: text(data.side), type: other ? `${type} (${other})` : type, quantity: number(data.quantity),
    limitCents: price(data.limit_price), stopCents: price(data.stop_price), hold: holdFor(data),
  };
}

const placedData = z.object({
  order: z.object({
    id: z.string().min(1).max(100),
    ref_id: z.string().nullish(), symbol: z.string().nullish(), side: z.string().nullish(), type: z.string().nullish(), quantity: num.nullish(), state: z.string().min(1),
  }),
});

/** Robinhood's answer to an order. It has to be this order, as far as the answer says. */
export function readPlaced(response: unknown, order: OrderToSend): Placed {
  const { order: got } = parse("place_equity_order", response, placedData);
  const wanted = { ref_id: order.key, symbol: order.symbol, side: order.side };
  const differs = (["ref_id", "symbol", "side"] as const).find((k) => got[k] && got[k].toLowerCase() !== wanted[k].toLowerCase())
    ?? (got.type && !(order.type === "stop" ? ["market", "stop_market"] : ["limit"]).includes(got.type.toLowerCase()) ? "type" : null)
    ?? (got.quantity !== null && got.quantity !== undefined && got.quantity !== order.quantity ? "quantity" : null);
  if (differs) throw new ResponseError("place_equity_order", `the answer has a different ${differs}`);
  if (brokerMeaning(got.state) === null) throw new ResponseError("place_equity_order", "the answer has a state Dawn doesn't know");
  // Whatever became of it since, it exists now. The order list says the rest.
  return { kind: "accepted", brokerId: got.id };
}

const refusal = z.object({ non_field_errors: z.array(z.string()).min(1) });
/** Whether a failed call's text is Robinhood clearly saying no (as reported in public, 2026-07). A lost connection isn't. */
export function isRefusal(error: string): boolean {
  try {
    return refusal.safeParse(JSON.parse(error)).success;
  } catch {
    return false;
  }
}

/** The account's answer to a cancel. "accepted" only means Robinhood was asked. */
const cancelData = z.object({ accepted: z.literal(true) });

export class RobinhoodOrders implements OrderBroker {
  readonly name = "robinhood";
  readonly holdsStops = true;
  /** Looked up once per process. A tool input only: never stored or logged. */
  private account: string | null = null;
  /** What the account held last, so its prices can be asked for along with everything else. */
  private held: string[] = [];

  constructor(
    private readonly options: BridgeOptions = {},
    private readonly clock: () => Date = () => new Date(),
    private readonly read: Read = bridgeRead,
    private readonly send: Send = bridgeOrder,
  ) {}

  private async ask(calls: BridgeCall[]): Promise<unknown[]> {
    return (await this.read(calls, { ...this.options, timeoutMs: this.options.timeoutMs ?? READ_MS })).results.map((r) => r.response);
  }

  private async accountNumber(): Promise<string> {
    return (this.account ??= agenticAccountNumber((await this.ask([{ tool: "get_accounts", input: {} }]))[0]));
  }

  private order(tool: string, input: Record<string, string>): Promise<OrderCall> {
    return this.send({ tool, input }, this.options);
  }

  async fresh(symbol: string): Promise<Fresh> {
    const account = await this.accountNumber();
    // Dated from before the question, so it never looks newer than it is.
    const ts = this.clock();
    const prices = quoteCalls([...new Set([symbol, ...this.held])]);
    const calls = [...prices, ...accountCalls(account), { tool: "get_equity_tradability", input: { account_number: account, symbols: [symbol] } }, dailyBarsCall([symbol], addDays(etDate(ts), -PAST_DAYS))];
    const answers = await this.ask(calls);
    let quotes = answers.slice(0, prices.length).flatMap(parseQuotes);
    const raw = accountResponses(answers.slice(prices.length));
    const [tradable, past] = answers.slice(prices.length + 4);
    const positions = await this.priced(parsePositions(raw.positions), quotes, (more) => { quotes = [...quotes, ...more]; });
    const quote = quotes.find((q) => q.symbol === symbol);
    if (!quote) throw new ResponseError("get_equity_quotes", "no quote for this stock");
    return {
      quote,
      portfolio: { ts, ...parsePortfolio(raw.portfolio), positions, orders: parseOrderReadings(raw.orders), tradeApprovals: parseTradeApprovals(raw.approvals) },
      tradable: parseTradable(tradable, symbol),
      closes: parseDailyBars(past).filter((b) => b.symbol === symbol).map(({ ts: day, close }) => ({ ts: day, close })),
    };
  }

  /** Positions with their value. A stock that's new in the account needs one more question. */
  private async priced(held: Omit<PositionInput, "marketValue">[], quotes: QuoteInput[], add: (more: QuoteInput[]) => void): Promise<PositionInput[]> {
    this.held = held.map((p) => p.symbol);
    const missing = this.held.filter((s) => !quotes.some((q) => q.symbol === s));
    const more = missing.length > 0 ? (await this.ask(quoteCalls(missing))).flatMap(parseQuotes) : [];
    add(more);
    return valued(held, [...quotes, ...more]);
  }

  async preview(order: OrderToSend): Promise<Preview> {
    const call = await this.order("review_equity_order", orderInput(await this.accountNumber(), order));
    if (call.kind !== "answer") throw new ResponseError("review_equity_order", "no answer");
    return readPreview(call.response, order);
  }

  async place(order: OrderToSend): Promise<Placed> {
    const call = await this.order("place_equity_order", { ...orderInput(await this.accountNumber(), order), ref_id: order.key });
    if (call.kind === "not-made") return { kind: "not-made" };
    if (call.kind === "failed" && isRefusal(call.error)) return { kind: "refused" };
    if (call.kind !== "answer") throw new ResponseError("place_equity_order", "no clear answer");
    if (isRefusal(responseText(call.response) ?? "")) return { kind: "refused" };
    return readPlaced(call.response, order);
  }

  async look(symbols: string[]): Promise<Look> {
    const [orders, ...quotes] = await this.ask([ordersCall(await this.accountNumber()), ...quoteCalls(symbols)]);
    return { orders: parseOrderReadings(orders), quotes: quotes.flatMap(parseQuotes) };
  }

  async cancel(brokerId: string): Promise<void> {
    const call = await this.order("cancel_equity_order", { account_number: await this.accountNumber(), order_id: brokerId });
    if (call.kind !== "answer") throw new ResponseError("cancel_equity_order", "no answer");
    parse("cancel_equity_order", call.response, cancelData);
  }
}
