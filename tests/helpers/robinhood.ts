import type { BridgeCall, bridgeOrder, bridgeRead, OrderCall } from "@/lib/broker/cli-bridge";
import { RobinhoodOrders } from "@/lib/broker/robinhood-orders";
import type { OrderReading, OrderToSend } from "@/lib/execution/broker";
import type { PretendBroker } from "@/lib/execution/pretend-broker";

// A pretend Robinhood: the pretend broker behind Robinhood's own tools and
// answers, as far as they're known, with a Claude in between that can skip a
// call or lose its answer. All values are made up.

export const ACCOUNT = "FAKE0003";
/** get_equity_tradability's row, in the shape the probe showed on 2026-12-27. */
export const rawTradability = (over: object = {}) => ({
  symbol: "TEST", name: "Test Company", simple_name: "Test", state: "active", country: "US", tradeable: true, fractional_tradability: "tradable",
  extended_hours_fractional_tradability: true, all_day_tradability: "tradable", twenty_four_seven_tradability: "tradable", short_selling_tradability: "tradable",
  account_type_tradabilities: [{ account_type: "made_up", account_type_tradability: "tradable" }], ...over,
});
export const wrap = (data: unknown) => JSON.stringify({ data, guide: "advice for the model" });
const text = (n: number | null | undefined) => (n === null || n === undefined ? null : n.toFixed(6));

/** What Claude does with one order call: makes it, provably never makes it, makes it and loses the answer, or gets stuck before making it. */
export type Relay = "makes" | "skips" | "loses" | "sticks";

export interface Sent {
  tool: string;
  input: Record<string, unknown>;
}

/** An order as the order list shows it. */
export function rawOrder(o: OrderReading, refId: string | null): Record<string, unknown> {
  const stop = o.stopCents !== null && o.stopCents !== undefined;
  return {
    id: o.brokerId, ref_id: refId, symbol: o.symbol, side: o.side, type: stop ? "market" : "limit", trigger: stop ? "stop" : "immediate", state: o.state,
    quantity: text(o.quantity), cumulative_quantity: text(o.filledQuantity), price: text(o.limitCents == null ? null : o.limitCents / 100), stop_price: text(stop ? o.stopCents! / 100 : null),
    average_price: text(o.avgFillPrice), time_in_force: stop ? "gtc" : "gfd", market_hours: "regular_hours", placed_agent: o.placedAgent, agent_initiated: o.agentInitiated, created_at: o.createdAt.toISOString(),
  };
}

export const rawQuote = (symbol: string, q: { last: number; bid: number | null; ask: number | null; previousClose: number | null; ts: Date }) => ({
  symbol, quote: { symbol, last_trade_price: text(q.last), venue_last_trade_time: q.ts.toISOString(), bid_price: text(q.bid), ask_price: text(q.ask), previous_close: text(q.previousClose), has_traded: true, state: "active" },
  close: { price: text(q.previousClose) },
});

/** The preview that repeats an order, with nothing to complain about. */
export const rawPreview = (input: Record<string, unknown>, over: object = {}) =>
  wrap({
    // Not repeated by the real one: the account, how long the order lasts, and its hours.
    ...input, account_number: undefined, time_in_force: undefined, market_hours: undefined,
    order_checks: {},
    quote_data: {
      symbol: input.symbol, last_trade_price: "20.000000", venue_last_trade_time: "2027-01-05T15:00:00Z", last_non_reg_trade_price: null, venue_last_non_reg_trade_time: null,
      adjusted_previous_close: "19.900000", previous_close: "19.900000", previous_close_date: "2027-01-04",
      bid_price: "19.990000", venue_bid_time: "2027-01-05T15:00:00Z", ask_price: "20.010000", venue_ask_time: "2027-01-05T15:00:00Z", has_traded: true, state: "active",
    },
    market_data_disclosure: "Made-up disclosure.", customer_approval_required: false, ...over,
  });
/** What the real account's previews added on 2026-12-31, with made-up amounts: the setting's reason, and the warning for too little money. */
export const BY_SETTING = { customer_approval_required: true, customer_approval_required_reason: "account_setting" };
export const NOT_ENOUGH = { order_checks: { alertType: "EQUITY_NOT_ENOUGH_BP", equityNotEnoughBpAlertDetails: { brokerageAccountType: "INDIVIDUAL", depositAmount: { amount: "4321.0900", currency: "USD" } } } };

const orderFrom = (i: Record<string, unknown>): OrderToSend => {
  const common = { key: String(i.ref_id ?? "preview"), symbol: String(i.symbol), quantity: Number(i.quantity) };
  return i.type === "stop_market"
    ? { ...common, side: "sell", type: "stop", stopCents: Math.round(Number(i.stop_price) * 100) }
    : { ...common, side: i.side as "buy" | "sell", type: "limit", limitCents: Math.round(Number(i.limit_price) * 100) };
};

/** Dawn's Robinhood code in front of a pretend broker, and everything it sent. */
export function throughRobinhood(pretend: PretendBroker, clock: () => Date, relay: (sent: Sent) => Relay = () => "makes") {
  const sent: Sent[] = [];
  const refId = (o: OrderReading) => pretend.book.find((b) => b.brokerId === o.brokerId)?.key ?? o.refId ?? null;

  const answer = async (calls: BridgeCall[]): Promise<unknown[]> => {
    const asked = (tool: string) => calls.filter((c) => c.tool === tool);
    const symbols = asked("get_equity_quotes").flatMap((c) => c.input.symbols as string[]);
    // Only a look moves the pretend orders along, as with the pretend broker itself.
    const whole = asked("get_portfolio").length > 0;
    const look = !whole && asked("get_equity_orders").length > 0 ? await pretend.look(symbols) : null;
    const fresh = look ? null : await Promise.all(symbols.map((s) => pretend.fresh(s)));
    const quotes = look ? look.quotes : fresh!.map((f) => f.quote);
    const portfolio = fresh?.[0]?.portfolio;
    const orders = look?.orders ?? portfolio?.orders ?? [];
    return calls.map(({ tool, input }) => {
      switch (tool) {
        case "get_accounts": return wrap({ accounts: [{ account_number: "FAKE0001", agentic_allowed: false }, { account_number: ACCOUNT, agentic_allowed: true }] });
        case "get_equity_quotes": return wrap({ results: quotes.filter((q) => (input.symbols as string[]).includes(q.symbol)).map((q) => rawQuote(q.symbol, q)) });
        case "get_portfolio": return wrap({ total_value: text(portfolio!.accountValue), cash: text(portfolio!.cash), buying_power: { buying_power: text(portfolio!.buyingPower) } });
        case "get_equity_positions": return wrap({ positions: portfolio!.positions.map((p) => ({ symbol: p.symbol, quantity: text(p.quantity), average_buy_price: text(p.avgCost), type: "long" })) });
        case "get_equity_orders": return wrap({ orders: orders.map((o) => rawOrder(o, refId(o))) });
        case "get_trade_approval_setting": return wrap({ setting: { account_number: ACCOUNT, human_must_approve_trades: portfolio!.tradeApprovals } });
        case "get_equity_tradability": return wrap({ results: (input.symbols as string[]).map((symbol) => rawTradability({ symbol })) });
        case "get_equity_historicals": return wrap({ results: (input.symbols as string[]).map((symbol) => ({
          symbol, interval: "day", bars: fresh![symbols.indexOf(symbol)].closes.map((c) => ({ begins_at: `${c.ts.toISOString().slice(0, 10)}T00:00:00Z`, open_price: text(c.close), high_price: text(c.close), low_price: text(c.close), close_price: text(c.close), volume: 1000, session: "reg" })),
        })) });
        default: throw new Error(`The pretend Robinhood has no ${tool}.`);
      }
    });
  };
  const read: typeof bridgeRead = async (calls) => ({ costUsd: 0, results: (await answer(calls)).map((response, i) => ({ ...calls[i], response })) });

  const make = async ({ tool, input }: Sent): Promise<OrderCall> => {
    if (tool === "review_equity_order") return { kind: "answer", response: rawPreview(input) };
    if (tool === "cancel_equity_order") {
      return pretend.cancel(String(input.order_id)).then<OrderCall, OrderCall>(() => ({ kind: "answer", response: wrap({ accepted: true }) }), () => ({ kind: "failed", error: '{"non_field_errors":["Made up: too late."]}' }));
    }
    try {
      const placed = await pretend.place(orderFrom(input));
      if (placed.kind !== "accepted") return { kind: "failed", error: '{"non_field_errors":["Made up: no."]}' };
      if (!placed.brokerId) return { kind: "answer", response: wrap({ order: { state: "queued" } }) }; // garbled
      return { kind: "answer", response: wrap({ order: { id: placed.brokerId, symbol: "", side: input.side, type: input.type, state: "queued", quantity: text(Number(input.quantity)), average_price: null, placed_agent: "agentic", ref_id: input.ref_id } }) };
    } catch {
      return { kind: "unknown", why: "timed out" };
    }
  };
  const send: typeof bridgeOrder = async (call) => {
    sent.push(structuredClone(call));
    const how = relay(call);
    if (how === "skips") return { kind: "not-made" };
    if (how === "sticks") return { kind: "unknown", why: "timed out" };
    const result = await make(call);
    return how === "loses" ? { kind: "unknown", why: "timed out" } : result;
  };
  return { broker: new RobinhoodOrders({}, clock, read, send), sent };
}
