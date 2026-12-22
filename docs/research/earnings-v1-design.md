# earnings-v1 design run

Version: `earnings-v1-design`. Written 2026-12-22, before any earnings result of the 75 stocks it uses was fetched, and before any of its three rules was run on real data.

## Question

After a large company reports a higher profit than analysts expected, does one of three fixed rules for buying it show better timing than chance on the learn group, well enough to be worth one check on the test group?

Studies disagree on the effect, called post-earnings-announcement drift. [Martineau (2022)](https://nowpublishers.com/article/Details/CFR-0122) found none for large stocks since 2006; [newer papers disagree](https://anderson-review.ucla.edu/is-post-earnings-announcement-drift-a-thing-again). "No edge" is a likely answer. This run can only nominate a rule. It adopts nothing.

## Data

- **Symbols:** the 75 learn stocks of `universe-v2` (`LEARN_V2` in `src/lib/research/universe.ts`). The code refuses any other symbol, so the 75 test stocks stay untouched.
- **Dates:** reports and completed daily prices from 2021-12-20 through 2026-12-18. Nothing outside those dates is used.
- **Results:** expected and actual profit per share, the report date and the time of day, from Robinhood's earnings calendar, fetched with `npm run research:earnings-fetch` into tables of their own. The run refuses to start while any date is missing.
- **Left out:** a stock with 61 bars or fewer, or with no report at all, is listed and left out. A stock with no stored prices stops the run. Rows that fail validation are left out and counted.
- **What's already been seen:**
  - The learn stocks' prices were used to measure seven other rules: `trend-v1` (on 25 of them) and the six [`trend-v2` candidates](trend-v2-design.md). None showed an edge.
  - For the learn stocks' earnings, only how many report in the 31 days after 2026-12-22 (9 of 75). No past date or result.
  - The latest results of 8 watchlist stocks, none of them in `universe-v2`: 7 beat and 1 missed. Six years of the watchlist's history were counted, not read, to see whether this test was possible.

## Method

### When a result counts

At the close of the first session that could react to it. A report before the open counts that day. One after the close, or with no stated time, counts the next session. Weekends and holidays move it to the next session with a price. Dawn buys at the open after that. If two reports reach the same session, the later one counts.

A **beat** is an actual figure above the expected one, both compared to the nearest hundredth of a cent. A report missing either figure is unknown, which is not a beat.

### The three rules

| Rule | Buys when | Stop / target / longest hold |
|---|---|---|
| `beat` | A beat counts that session | 3 / 6 × ATR(14), 60 bars |
| `beat-rise` | The same, and the stock rose more than SPY from the previous close to that session's close | 3 / 6 × ATR(14), 60 bars |
| `trend-beat` | The stock passes `trend-v1`, and its latest report first counted at most 60 sessions ago and was a beat | 2 / 3 × ATR(14), 20 bars |

- 60 sessions is about the time between two quarterly reports. The exits are `trend-v2`'s slow ones and `trend-v1`'s. Nothing here was tuned on real data.
- A day counts only if all three rules can be worked out on it: 61 earlier bars, a positive ATR, and SPY prices that day and the day before.
- They're in `src/lib/research/earnings-v1.ts`, with tests that later prices and reports never change an earlier signal.

### Fills, exits and costs

The same as [`trend-v2`'s](trend-v2-design.md#fills-exits-and-costs): entry at the next open, one position per stock, a stop before a target on the same day, the day-of-purchase rule, 20 basis points per round trip, and trades still open at the end left out.

### What each rule is compared with

**The same signals on shifted dates,** as in `trend-v2`: each stock's own pattern of signal days is moved along, wrapping round, and traded with the same exits and costs. 1,000 runs, seeds 1 to 1000. The number compared is the mean excess over SPY per trade.

**Two changes from `trend-v2`,** both made on made-up prices only:

1. **All stocks move together,** by the same share of their days. Most companies report in the same few weeks, so their trades share luck. When large stocks drifted from SPY as a group, moving each stock by its own amount understated that luck by about half for `beat`: the shifted runs' spread was 0.23 points where the real spread between markets was 0.44.
2. **Never by less than 10% of the days** (about 119 sessions), in either direction. A smaller move buys just before the report that caused the signal, so the comparison would hold known winners. Before this change, `trend-beat`'s shifted runs spread three times too wide.

`trend-v2` had neither change. All six of its candidates also failed to beat SPY, which doesn't depend on shifting, so its verdict stands.

### Checked first on made-up markets

75 stocks, about 1,255 days, reports every 63 sessions bunched into three weeks, and a surprise priced in at once. 240 shifted runs each, on markets generated after the method was fixed:

| Made-up market | At least one rule qualified |
|---|---|
| Nothing works: stocks grow alike | 0 of 12 |
| Nothing works: uneven growth, faster growers beat more often | 1 of 12 |
| Nothing works: the same, and beats follow a rise | 0 of 12 |
| Nothing works: the same as the second, and large stocks drift from SPY as a group | 1 of 24 |
| Like the last one, and a beat adds 0.15% a day for 60 sessions (about 9% in all) | 15 of 15 |
| A beat adds 0.10% a day (about 6%) | 15 of 15 |
| A beat adds 0.05% a day (about 3%) | 10 of 15 |
| A beat adds 0.025% a day (about 1.5%) | 4 of 15 |

So useless rules passed in 2 of 60 markets, within the 5% allowed. **A small real effect would probably be missed.** Real markets are messier than these, so both kinds of mistake may be more common than the table suggests.

### Command

`npm run research:earnings`. It reads only the database, and it's deterministic: fixed seeds and fixed dates.

## Verdict

A rule with fewer than 200 closed trades gets **no verdict**. Otherwise it **qualifies** if all three hold on the learn group:

1. its mean net return per trade is above 0;
2. its mean excess over SPY per trade is above 0;
3. its mean excess over SPY is above the 98.33rd percentile of its shifted runs (5% shared between three rules).

If several qualify, the one with the largest lead is chosen: its mean excess minus the shifted runs' median, divided by their standard deviation. An exact tie goes to the one listed first.

**What each verdict leads to.**

- **One is chosen:** it's frozen unchanged and gets its own pre-registered note before one check on the test group, with the same comparison. Even a pass there leads only to a forward test ([draft](validation-v2.md)).
- **None qualifies, or there's no verdict:** this question is closed. The Screener keeps showing results for reading only, and the test group stays unused.

## Bias and limitations

- **Stocks already used.** These prices have been used to measure seven rules before. Three more tries make a lucky pass likelier than the 5% above.
- **Past winners.** Today's largest companies did well, partly because they kept beating expectations. Shifting a stock's own signals removes the credit for owning a winner, but not all of it.
- **The expected figure.** Robinhood's may not be exactly what analysts said the day before the report. If it was updated afterwards, results here could look better than anyone could have traded. Dawn can't check this for past reports.
- **Profit per share only.** Revenue, guidance and what investors already hoped for also move a stock. A "beat" can come with a fall; `beat-rise` partly covers that.
- **No stated time.** Such a report counts a session late if it came before the open, which can only miss part of a move.
- **The live rule against buying just before earnings isn't applied.** `beat` and `beat-rise` usually exit before the next report; `trend-beat` may hold through one.
- **Wide moves.** ATR is higher right after a report, so stops and targets are wider than on shifted dates.
- **Same years in both groups, overlapping trades, daily bars, no dividends or taxes:** as in [`trend-v2`](trend-v2-design.md#bias-and-limitations).

## Result

Run on 2026-12-22 with `npm run research:earnings`, after this note was merged ([PR #49](https://github.com/Billyye4/dawn-trader/pull/49)), with everything above this section and the code unchanged since. It ran twice, with identical output. Fetching the earnings results began after the merge.

**The data was complete.** All 59 windows were stored, with no bad rows. All 75 stocks were used, and 72 of them had 20 quarterly reports; CEG (18), GEV (11) and SPCX (2) listed later. Of 1,471 reports, 1,192 beat, 220 missed, 39 matched, and 20 had no expected figure. Every report had a time of day. These counts, apart from the results, were checked before the test ran.

All returns are per trade, after the 0.20% cost.

| Rule | Closed trades | Mean net return (95% interval) | Mean excess over SPY | Shifted dates: median, 98.33rd percentile | Lead |
|---|---|---|---|---|---|
| `beat` | 1,045 | +1.63% (+0.48% to +2.78%) | −0.46% | +0.08%, +0.67% | −1.82 |
| `beat-rise` | 613 | +1.44% (+0.10% to +2.78%) | −0.36% | +0.13%, +1.02% | −1.22 |
| `trend-beat` | 2,875 | +0.21% (−0.16% to +0.57%) | −0.18% | −0.21%, +0.02% | +0.27 |

| Rule | At least 200 trades | 1. Mean above 0 | 2. Excess over SPY above 0 | 3. Excess above the shifted runs' 98.33rd percentile | Qualifies |
|---|---|---|---|---|---|
| `beat` | Yes | Yes | No | No | No |
| `beat-rise` | Yes | Yes | No | No | No |
| `trend-beat` | Yes | Yes | No | No | No |

**Verdict: none qualifies.** This question is closed, and the test group stays unused.

What it means:

- **The gains came from the market again.** All three made money, but holding SPY over the same days made more.
- **Beating expectations is the normal case.** 82% of the reports with both figures were beats, so a beat says little about which stock will do better.
- **The cost estimate doesn't explain it.** With no trading cost at all, `trend-beat` would have been 0.02% per trade ahead of SPY and the other two still behind. All three would still fail condition 3, because the shifted runs pay the same cost.
- **Don't read the negative leads as proof that a beat is bad news.** `beat` did worse than 96% of its shifted runs, but this run was set up to find rules that work, not to show that one is harmful.
- **A small edge isn't ruled out.** As stated in advance, this run would probably miss one of about 1.5%.

The learn group's earnings results have now been seen for these three rules, and any new design must say so. Rerunning this one with changed settings would be tuning. A new question needs new ideas, a new version and a new note.
