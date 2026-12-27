import type { PositionInput, QuoteInput } from "@/lib/ingest/types";
import type { BridgeCall } from "./cli-bridge";
import { quotesCall } from "./requests";
import { QUOTE_BATCH, ResponseError } from "./robinhood";

// One reading of the agentic account, shared by ingest (robinhood-provider.ts)
// and the order broker (robinhood-orders.ts), so both see the same account.

/** The raw account responses one portfolio read collects, in call order. */
export interface AccountResponses {
  portfolio: unknown;
  positions: unknown;
  orders: unknown;
  approvals: unknown;
}

/**
 * The account calls of every portfolio read: the portfolio, positions, recent
 * orders (for the unknown-order check) and the trade approvals setting. All four
 * go in the same CLI run, so the order check costs no extra run.
 */
export function accountCalls(account_number: string): BridgeCall[] {
  return [
    { tool: "get_portfolio", input: { account_number } },
    { tool: "get_equity_positions", input: { account_number } },
    ordersCall(account_number),
    { tool: "get_trade_approval_setting", input: { account_number } },
  ];
}

/** The account's newest equity orders, open and finished. */
export const ordersCall = (account_number: string): BridgeCall => ({ tool: "get_equity_orders", input: { account_number } });

export function accountResponses(responses: unknown[]): AccountResponses {
  const [portfolio, positions, orders, approvals] = responses;
  return { portfolio, positions, orders, approvals };
}

/** Quote requests for any number of symbols, as many in each as Robinhood takes. */
export function quoteCalls(symbols: string[]): BridgeCall[] {
  const calls: BridgeCall[] = [];
  for (let i = 0; i < symbols.length; i += QUOTE_BATCH) calls.push(quotesCall(symbols.slice(i, i + QUOTE_BATCH)));
  return calls;
}

/** Positions carry no price, so they're valued at the latest quote. One without a quote is an error, never a guess. */
export function valued(held: readonly Omit<PositionInput, "marketValue">[], quotes: readonly Pick<QuoteInput, "symbol" | "last">[]): PositionInput[] {
  const price = new Map(quotes.map((q) => [q.symbol, q.last]));
  return held.map((p) => {
    const last = price.get(p.symbol);
    if (last === undefined) throw new ResponseError("get_equity_quotes", `no quote for held symbol ${p.symbol}`);
    return { ...p, marketValue: Math.round(p.quantity * last * 100) / 100 };
  });
}
