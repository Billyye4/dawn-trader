# My picks check

Version: `my-picks-v1`. Written 2026-12-22, before the first pick was logged.

## Question

Do the stocks you pick yourself, from the news and your own reading of it, beat SPY over the next month, and by more than similar stocks do?

Why it's asked: no fixed rule tested so far has beaten SPY. Old prices can't test news-based picking, because Dawn has no stored news and Claude already knows how past events turned out. So picks are logged as they're made and scored later.

## Data

- **Picks:** each stock you log on the Picks page (`MyPick`), whether you really bought it or it's only an idea. Withdrawn picks aren't scored.
- **What a pick holds:** the symbol, a reason, a note, whether you bought it, and the watchlist at that moment. No share counts or dollars.
- **Honest records:** Dawn sets the time. A pick can't be edited or deleted. It can be withdrawn only before its scoring starts, and stays in the list. A stock has one open pick at a time.
- **Refused:** SPY, and the 75 stocks held back for a later research test (`TEST_V2`).
- **What's already been seen:** no pick existed when this was written.

## Method

- **Start:** the daily close on the day the pick is logged, or on the next trading day if it's logged after the close. Logging late in the day gains nothing.
- **End:** the daily close 21 trading days later, about a month, counted on SPY's daily prices.
- **Against SPY:** the stock's return minus SPY's over those days, in percentage points.
- **Against similar stocks:** the stock's return minus the average of 5 stocks from the watchlist saved with the pick. They're the 5 whose usual daily move (ATR(14) as a share of the price, over the 60 trading days before the start) was closest to the pick's. Jumpy stocks make big gains by luck more often, and SPY alone doesn't show that.
- **No costs,** dividends, position sizes, stops or targets.
- **Missing prices:** a score waits until every price is there. It's never filled in with a guess. A pick with too little history to find 5 similar stocks is shown against SPY and doesn't count toward the verdict.
- **Splits:** Robinhood adjusts old prices for a split, but Dawn only fetches the last two weeks again. If neighbouring prices fetched at different times are 30% or more apart, the score waits while the worker fetches that stock's history again.
- **Repeats:** the same stock starting on the same day counts once.
- **The range:** the average against similar stocks, plus or minus 1.25 times the usual 95% half-width (Student's t). Picks that started in the same stretch of 21 trading days are treated as one group, since they share the market's moves.
- The code is `src/lib/picks/score.ts`. It has no randomness.

### Checked first on made-up markets

Four kinds of picker with no skill, at three speeds, in calm and rough markets: 24 cases with 1,000 markets each.

| Width | Lucky passes, over the 24 cases |
|---|---|
| 1 (usual) | Up to 5.8% in a first, smaller run (24 cases of 800 markets, 8 of which could never pass) |
| **1.25** | **0.6% to 4.4%** |

1.25 was picked from that first run, then checked on the new markets above.

Then the picks were given a real edge, in rough markets, by a picker who chooses from all the stocks:

| Real edge a month | Passed at about 1 pick a week | At 2 a week | At 8 a week |
|---|---|---|---|
| 2 points | 8% | 9% | 26% |
| 5 points | 40% | 36% | 74% |
| 10 points | 85% | 78% | 96% |

**What this means, before any result:** a real but ordinary edge will usually fail this check. Two points a month is about 24 points a year, a very large edge, and at one or two picks a week it would pass less than 1 time in 10. More picks help more than anything else.

## Verdict

It's judged once, on the first day when the scored picks number at least 40, come from at least 20 different days, and started in at least 5 different stretches of 21 trading days. The third condition is there because picks from one or two months mostly measure those months. In the first made-up markets, 40 picks from 20 days in a row could never pass, even with a real edge of 10 points.

If that hasn't happened by 2027-12-22, it's judged then with what there is. With fewer than 20 scored picks or fewer than 5 stretches, the result is "not enough data".

A pass needs all three:

1. The average against SPY is above 0.
2. The average against similar stocks is above 0.
3. The low end of the range against similar stocks is above 0.

**What each verdict leads to.** Nothing automatic. A pass supports planning an agent that reads news the way you do, with its own check. A fail means no evidence of an edge, not proof that there's none. Neither changes a limit, the screen, the gate, the agent or what can be approved.

**Shown but not judged:** the same scores at 63 trading days, the averages for bought picks, ideas and each reason, and for a sale, the stock against SPY from pick to sale and over the 21 trading days after it.

## Bias and limitations

- **You choose what to log.** An idea you leave out isn't counted, so log every idea you'd seriously buy, when you have it.
- **It isn't your real result.** Prices are daily closes, and selling doesn't change the one-month score.
- **The agent's picks may influence yours.** The agent never sees yours.
- **Similar means equally jumpy, not the same business.** Five watched stocks can't match a pick's industry.
- **The watchlist isn't neutral.** It holds today's large companies, which have done well.
- **A stock that stops trading** keeps waiting for a price and never counts. The page shows how many picks are logged and how many are scored.
- **A price that arrives late** can add a pick that should have counted earlier. That could change which day the check is judged on.
- **Splits smaller than 30%** aren't noticed.
- **Looking at reasons one by one** will make one look good by luck. Those rows are only for ideas.

## Result

Not run yet.
