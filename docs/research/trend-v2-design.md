# trend-v2 design run

Version: `trend-v2-design`. Written 2026-12-21, before any price for the 100 added stocks was fetched and before any of the six candidates was run on real prices.

## Question

Does one of six fixed candidate rules show better timing than chance on the learn group, well enough to be worth one check on the test group?

`trend-v1` showed no edge ([cross-check](trend-v1-cross-check.md)). This run looks for a replacement. It can only nominate a candidate. It adopts nothing.

## Data

- **Symbols:** `universe-v2` in `src/lib/research/universe.ts`: the 50 in `universe-v1` plus the next 100 largest US companies by market value, one share class each, leaving out the 10 symbols already examined. The ranking is companiesmarketcap.com's list of US companies, read on 2026-12-21 (the page shows no date of its own). Chosen by size, not by performance.
- **Groups:** the added stocks are split by rank like the first 50: odd ranks learn, even ranks test. That gives 75 each. **This run uses the learn group only**; the code refuses any other symbol.
- **Dates:** completed daily bars from Robinhood's `5year` span, through 2026-12-18. Later bars are never used.
- **Too little history:** a stock needs 253 bars to signal. One with fewer is reported and left out. If a stock has no stored prices at all, the run stops rather than look at part of the group.
- **What's already been seen:** `trend-v1`'s results on `universe-v1`: the pooled numbers, each half and each year. The 25 `universe-v1` stocks in this learn group are part of that. Nothing has been seen for the 100 added stocks. No candidate below has been run on any real price.

## Method

### The six candidates

Three ideas from published work, each with and without a market filter. They're worked out at the close of a day from that day and earlier ones only, in `src/lib/research/trend-v2.ts`.

| Idea | Signal | Stop / target / longest hold | Source |
|---|---|---|---|
| `strength` | The stock's return from 252 to 21 bars ago is above SPY's over the same dates | 3 / 6 × ATR(14), 60 bars | Momentum, leaving out the last month: Jegadeesh and Titman (1993) |
| `near-high` | The close is at or above 95% of the highest price of the last 252 bars | 3 / 6 × ATR(14), 60 bars | 52-week high: George and Hwang (2004) |
| `dip` | The close is above its 200-day average and RSI(2) is under 10 | 2 / 3 × ATR(14), 5 bars | Short-term reversal: Jegadeesh (1990); the RSI(2) form is a well-known trading rule, not an academic result |

- **Market filter** (`+market`): SPY's close is above its 200-day average that day, after Faber (2007).
- **Exact numbers** (95%, RSI under 10, the stops, targets and holds) are round or commonly used values. They were not tuned on any of this data.
- **Same days for all:** a day counts only if every idea can be worked out on it.

### Fills, exits and costs

- Entry at the next open; one position per stock at a time; gaps fill at the open; a stop comes before a target on the same day, like `validation-v1`.
- **Day of purchase:** Dawn avoids day trades, so on that day only a loss of twice the stop distance sells, and a target waits for the next day, like the live checklist.
- **Cost:** 20 basis points per round trip. Checked 2026-12-21 against 601 stored regular-hours quotes for the watchlist and SPY: the median gap between bid and ask was 1.7 basis points and 9 in 10 were under 5.8. So 20 is on the careful side for those stocks. Real fills haven't been measured, and the added stocks may have wider gaps.
- Trades still open at the end are excluded.

### What each candidate is compared with

**The same signals on shifted dates.** Each stock's own pattern of signal days is moved along by a random number of days, wrapping round, and traded with the same exits and costs. That keeps how many signals each stock has and how they bunch, and breaks only the timing. 1,000 runs, seeds 1 to 1000. The number compared is the mean excess over SPY per trade.

**Why shifted dates.** `trend-v1`'s check used random entries spread evenly over all days, and this run was first planned that way. Tests on made-up prices, where no rule can work, showed that comparison is far too easy to beat, so it was replaced before any real price was used:

| Made-up markets where no rule works | Evenly spread random entries: at least one candidate qualified | Shifted dates, excess over SPY |
|---|---|---|
| All stocks grow alike | 18 of 52 | 0 of 16 |
| Some stocks simply grow faster | 52 of 52 | 0 of 32 |

(25 stocks for the first column and 75 for the second, 1,255 days, 240 comparison runs each.) With a strong edge planted (0.15% a day while a stock is near its high), shifted dates found it in 16 of 16 markets. With a weak one (0.05% a day) it found it in 0 of 16, so **this run can miss a small real edge**.

The old comparison was too lenient, not too strict, and `trend-v1` failed it anyway, so its verdict stands.

### Command

`npm run research:design`. It reads only the database, and it's deterministic: fixed seeds and a fixed last day.

## Verdict

A candidate **qualifies** if all three hold on the learn group:

1. its mean net return per trade is above 0;
2. its mean excess over SPY per trade is above 0;
3. its mean excess over SPY is above the 99.17th percentile of its shifted runs (5% shared between six candidates).

If several qualify, the one with the largest lead is chosen: its mean excess minus the shifted runs' median, divided by their standard deviation. An exact tie goes to the one listed first.

**What each verdict leads to.**

- **One is chosen:** it's frozen as `trend-v2`, unchanged, and gets its own pre-registered note before one check on the test group. That check asks for the same three things `trend-v1` had to show, with shifted dates in place of random entries: a 95% interval above 0, better than 95% of shifted runs, and a positive excess over SPY.
- **None qualifies:** this design is closed and the test group stays unused.

Either way nothing becomes tradable. That needs `validation-v2`'s forward test ([draft](validation-v2.md)).

## Bias and limitations

- **Past winners.** Today's largest companies are the ones that did well, so buying almost any of them looks good. Shifting each stock's own signals removes the credit for merely owning a winner. It doesn't remove everything: a stock that rose late is on this list because it rose late.
- **Ideas chosen with hindsight.** All three are famous, and the AI model that proposed them may know how they did in recent years. Only a forward test is free of that.
- **Same years in both groups.** The test group covers the same five years and the same market moves, so passing there is weaker evidence than it looks.
- **Picking strong stocks gets little credit.** The comparison rewards timing. An edge that comes only from choosing better stocks would mostly be missed.
- **Dependence.** The reported 95% intervals are clustered by entry week. With holds of up to 60 bars, trades from different weeks still overlap, so they are too narrow. They don't decide this verdict.
- **Data.** Daily bars can't show the order of moves within a day. Returns exclude dividends and taxes. Robinhood's history may be adjusted for splits.

## Result

Not run yet.

<!--
After the run, replace "Not run yet." with: the date, the command, the numbers
(tables), each condition's yes or no, the verdict exactly as the rules above
give it, and what it means in plain words. Then mark the note closed: running
it again with changed settings would be tuning. A new question gets a new
version and a new note.
-->
