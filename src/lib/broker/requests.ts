import type { BridgeCall } from "./cli-bridge";

// Price requests the way Robinhood's tools have described them since 2026-12-23: a
// list of symbols and a start time. Before that, Dawn sent one symbol with a span,
// or symbols joined with commas. `npm run probe:robinhood -- --candles` checks that
// these return the prices Dawn has stored; it passed on 2026-12-23.

/** Daily candles for up to 75 symbols, from an ET date on. Today's isn't included until it's finished. */
export function dailyBarsCall(symbols: string[], from: string): BridgeCall {
  return { tool: "get_equity_historicals", input: { symbols, interval: "day", start_time: from } };
}

/** 15-minute candles in regular hours for up to 75 symbols. Only finished candles come back. */
export function quarterHourCall(symbols: string[], start: Date, end: Date): BridgeCall {
  return {
    tool: "get_equity_historicals",
    input: { symbols, interval: "15minute", start_time: start.toISOString(), end_time: end.toISOString(), bounds: "regular" },
  };
}

/** Quotes for up to QUOTE_BATCH symbols; past 20, Robinhood leaves out the closes. */
export function quotesCall(symbols: string[]): BridgeCall {
  return { tool: "get_equity_quotes", input: { symbols } };
}
