// The research list: symbols used to measure rule sets. Stored bars for them
// have onWatchlist false, so the screener, agent, quotes, Markets and the
// worker's scheduled runs never see them, unless one is added to the watchlist.
// The learn half can be added; the test half (TEST_V2) can't, because it has to
// stay unseen until a rule is ready to be checked on it (src/lib/watchlist.ts).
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

// ---- universe-v2 ----
//
// universe-v1 plus the next 100 largest US companies by the same rule: one
// share class each, leaving out universe-v1 and EXAMINED (Alphabet's GOOG is
// the same company as GOOGL). Ranking read from companiesmarketcap.com's list of
// US companies on 2026-12-21; the page shows no date of its own. Frozen before
// any of the new prices were fetched. See docs/research/trend-v2-design.md.

export const UNIVERSE_V2_VERSION = "universe-v2";
export const UNIVERSE_V2_FROZEN = "2026-12-21";

/** Largest first. The order fixes the learn/test split, so it never changes. */
export const UNIVERSE_V2_ADDED: readonly string[] = Object.freeze([
  "SPCX", "PANW", "INTC", "ANET", "TXN", "CRWD", "AMGN", "AMAT", "LRCX", "DELL",
  "GEV", "APH", "GILD", "KLAC", "WELL", "C", "ADI", "BLK", "NEE", "DE",
  "UNP", "DHR", "APP", "SCHW", "COP", "TJX", "PFE", "FTNT", "NET", "IBKR",
  "LMT", "WDC", "SPGI", "VRTX", "PGR", "BA", "MO", "PLD", "MCK", "SCCO",
  "ADP", "LOW", "PH", "SBUX", "BMY", "CME", "SYK", "NEM", "ABNB", "SO",
  "REGN", "SNOW", "EQIX", "MAR", "HCA", "COF", "GD", "CVS", "VLO", "PWR",
  "MRNA", "ICE", "CEG", "MPC", "MRSH", "HWM", "DUK", "PSX", "MMM", "UPS",
  "GLW", "BNY", "WM", "CMCSA", "MSI", "AMT", "WMB", "SNPS", "CVNA", "EMR",
  "CSX", "CTAS", "CDNS", "KKR", "MNST", "ECL", "RCL", "SPG", "MCO", "SHW",
  "USB", "ELV", "NOC", "EPD", "PNC", "MDLZ", "ADBE", "HLT", "ITW", "TRV",
]);

export const UNIVERSE_V2: readonly string[] = Object.freeze([...UNIVERSE, ...UNIVERSE_V2_ADDED]);

/** universe-v1's halves plus the added symbols split the same way: 1st, 3rd, 5th... learn; 2nd, 4th, 6th... test. */
export const LEARN_V2: readonly string[] = Object.freeze([...LEARN, ...UNIVERSE_V2_ADDED.filter((_, i) => i % 2 === 0)]);
export const TEST_V2: readonly string[] = Object.freeze([...TEST, ...UNIVERSE_V2_ADDED.filter((_, i) => i % 2 === 1)]);

// ---- the bigger watchlist ----

/**
 * The 20 stocks added to the watchlist on 2026-12-22: the first 20 of LEARN_V2, in its frozen
 * order. Chosen by that rule alone, not by how they've done. The rule tests had already used them.
 */
export const WATCHLIST_ADDED: readonly string[] = Object.freeze(LEARN_V2.slice(0, 20));

/** The 30 stocks a run's screen must cover to count (docs/research/agent-research-mode-v3.md). */
export const CHECK_STOCKS: readonly string[] = Object.freeze([...EXAMINED, ...WATCHLIST_ADDED]);
