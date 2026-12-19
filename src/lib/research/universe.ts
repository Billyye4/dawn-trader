// The research list: symbols used only to measure rule sets, never traded or
// suggested unless someone adds one to the watchlist by hand. Stored bars for
// them have onWatchlist false, so the screener, agent, quotes, Markets and the
// worker's scheduled runs never see them.
//
// Frozen. Chosen by one fixed rule, not by how the stocks have done: the 50
// largest US-listed companies by market value as of the freeze date, one share
// class each, leaving out the 10 symbols already examined in the first
// real-data screen (EXAMINED). A change is a new version, never an edit.
// See docs/research/trend-v1-cross-check.md.

export const UNIVERSE_VERSION = "universe-v1";
export const UNIVERSE_FROZEN = "2026-12-19";

/** Largest first. The order fixes the learn/test split, so it never changes. */
export const UNIVERSE: readonly string[] = Object.freeze([
  "AMZN", "AVGO", "TSLA", "BRK.B", "LLY", "JPM", "WMT", "V", "ORCL", "MA",
  "XOM", "NFLX", "COST", "JNJ", "HD", "PLTR", "PG", "ABBV", "BAC", "UNH",
  "KO", "GE", "CVX", "CSCO", "WFC", "IBM", "PM", "TMUS", "CRM", "MS",
  "GS", "ABT", "AXP", "LIN", "MCD", "DIS", "RTX", "T", "INTU", "MRK",
  "PEP", "CAT", "UBER", "NOW", "VZ", "TMO", "BKNG", "ISRG", "QCOM", "BX",
]);

/** Symbols whose results had already been seen when the list was frozen. */
export const EXAMINED: readonly string[] = Object.freeze([
  "AAPL", "AMD", "ANT", "GOOGL", "META", "MRVL", "MSFT", "MU", "NVDA", "SNDK",
]);

/**
 * The two halves, by list rank: 1st, 3rd, 5th... learn; 2nd, 4th, 6th... test.
 * A future rule set is built only on `learn` and checked on `test`, so it's
 * never judged on the data it was built from.
 */
export const LEARN: readonly string[] = Object.freeze(UNIVERSE.filter((_, i) => i % 2 === 0));
export const TEST: readonly string[] = Object.freeze(UNIVERSE.filter((_, i) => i % 2 === 1));

/** SPY, the benchmark every excess return is measured against. */
export const BENCHMARK = "SPY";
