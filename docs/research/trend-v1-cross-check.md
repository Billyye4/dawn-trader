# trend-v1 cross-check on unseen symbols

Pre-registered 2026-12-19, before any price history for these symbols was fetched. The method and verdict below are fixed. The Result section is filled in once, after the run, whatever it shows.

## Question

Does `trend-v1`, unchanged, have an edge on symbols Dawn has never examined?

The first real-data screen pooled 99 holdout trades across the 10 watchlist symbols: −0.38% per trade, with a 95% interval of −2.59% to +1.84%. That can't tell an edge from luck. Per-trade results vary by about ±10%, so telling a +1% edge from luck takes about 400 trades. The watchlist can't give that many in a reasonable time, and its results have already been seen.

## Symbols

`universe-v1` in `src/lib/research/universe.ts`: the 50 largest US-listed companies by market value as of 2026-12-19, one share class each, leaving out the 10 symbols already examined. Chosen by size, not by performance. A symbol with fewer than 252 completed daily bars is reported but left out of the pooled results.

The list is split by rank into a learn half (ranks 1, 3, 5, …) and a test half (ranks 2, 4, 6, …). This check uses both halves, because it changes nothing in the rules. A future rule set is built only on the learn half and checked on the test half.

## Method

- **Rules and fills:** `trend-v1` and `validation-v1`'s simulation, unchanged. Signal on a completed bar, entry at the next open, stop at 2×ATR(14) and target at 3×ATR(14) from the entry, gaps and stop-first fills, a 20-bar time exit, one position per symbol at a time.
- **Costs:** 20 basis points per round trip.
- **History:** up to 5 years of completed daily bars per symbol, as Robinhood's `5year` span returns them, treated as one period. Bars before a symbol's 50th are warm-up only. Trades still open at the end are excluded.
- **Mean net return:** pooled across every closed trade. Its 95% interval uses standard errors clustered by the ISO week of entry (with the G/(G−1) small-sample correction), because trades opened in the same week share the market's moves.
- **Random-entry baseline:** the same symbols, the same exits, fills and costs, and the one-position rule. The only change is the entry: on each bar where ATR(14) exists, a seeded random draw enters at the rule's own overall signal rate. 200 repetitions with seeds 1 to 200. The rule's pooled mean is compared with the 95th percentile of the 200 baseline means.
- **Excess over SPY:** each trade's net return minus SPY's return from its open on the entry date to its close on the exit date. A trade without SPY bars on both dates is left out of this mean only.

## Verdict

**"Edge shown"** only if all three hold:

1. the lower bound of the 95% clustered interval on the mean net return per trade is above 0;
2. the mean net return is above the 95th percentile of the random-entry baseline;
3. the mean excess return over SPY is above 0.

Otherwise the verdict is **"no edge shown"**. Neither verdict adopts `trend-v1` or makes any symbol eligible. That needs `validation-v2`'s forward test ([draft](validation-v2.md)).

The learn half, the test half and each calendar year are reported as well. They describe the result; the verdict uses only the pooled numbers above.

## Bias and limitations

- **Past winners.** Today's largest companies are large partly because their stock rose over the last 5 years, so almost any long-only buying rule looks good on their history. The random-entry baseline buys the same stocks over the same years, so it shares that head start. That's why condition 2 is the main test, and why a positive mean alone proves nothing here.
- **Dependence.** Clustering by week handles trades that overlap in time, but not slower trends shared across weeks.
- **Data.** Daily bars can't show the order of moves within a day. Fills, spreads and liquidity aren't simulated beyond the cost assumption. Returns exclude dividends and taxes. Robinhood's history may be adjusted for splits.
- **One look.** This check runs once. Rerunning it with changed settings would be tuning, which needs a new note.

## Result

Not run yet.
