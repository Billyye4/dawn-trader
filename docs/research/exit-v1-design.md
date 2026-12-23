# exit-v1 design run

Version: `exit-v1-design`. Written 2026-12-23, before any of the exits below except Dawn's own was run on real prices. No price has to be fetched for it: the learn group's are already stored.

## Question

With the same buys, does a wide trailing stop, with or without a loss limit, earn more than Dawn's fixed stop and target?

Dawn sells at a stop, at a target, or (once the 20-day sale is back) after 20 trading days. A common way to trade by hand is different: let a winner run, and follow it with a trailing stop.

This compares ways to sell. It can't show that Dawn makes money: `trend-v1`'s buys [haven't beaten SPY](trend-v1-cross-check.md).

## Data

- **Symbols:** the 75 learn stocks of `universe-v2` (`LEARN_V2` in `src/lib/research/universe.ts`). The code refuses any other symbol, so the 75 test stocks stay unused.
- **Dates:** completed daily bars from 2021-12-20 through 2026-12-18. Nothing outside those dates is used. The first 50 sessions only warm up the screen.
- **Too little history:** a stock joins once it has the 50 bars the screen needs. A stock with no stored prices at all stops the run.
- **What's already been seen:** these prices were used to measure 13 rules or versions: `trend-v1` (on 25 of the stocks), six in [`trend-v2`](trend-v2-design.md), three in [`earnings-v1`](earnings-v1-design.md) and three in [`hold-v1`](hold-v1-design.md). Dawn's exits here are nearly `hold-v1`'s `sell-at-20`, so their result is already known: about +5.3% a year. No trailing stop and no fixed-percentage loss limit has been run on any real price.

## Method

### The exits

The buys and the cost are the same for all. "Day" counts trading days, with the day of purchase as day 1.

| Exit | Before the stock is up | Once it's up | Sold at the close of |
|---|---|---|---|
| `dawn` (compared against) | Stop at 2 × ATR(14) under the entry | Target at 3 × ATR(14) above it | day 20 |
| `yours` | Nothing | Up 10%, a stop is set 5% under the highest price since the purchase | day 63 |
| `yours+limit` | Stop at a 10% loss | The same as `yours` | day 63 |
| `trail-10` | Stop 10% under the highest price, from the start | The same stop | day 63 |
| `hold-63` (shown only) | Nothing | Nothing | day 63 |

A trailing stop only moves up. The percentages come from how the project's owner trades by hand. Other values weren't tried and won't be: the best of several would be luck.

### Selling

- A stop comes before a target on the same day. A gap past the stop fills at the open.
- **A gap past the target also fills at the open,** as a real limit order would. `hold-v1` filled it at the target, which would be unfair to `dawn` here. It's the only difference from `sell-at-20`.
- On the day of purchase, only a loss of twice the stop's distance sells: 4 × ATR(14) for `dawn`, 20% for `yours+limit` and `trail-10`. That day's high does count toward a trailing stop.

### The order of moves within a day

A daily bar has a high and a low, but not which came first. When a day's new high raises a trailing stop and that day's low is under it, the stop may or may not have been hit. So each exit runs twice:

| Reading | What it does | Used for |
|---|---|---|
| Main | Sells only when the close is also at or under the raised stop, which proves it was hit | Decides |
| Strict | Sells whenever it could have been hit, and takes 0.25% off the price of every stop sale | A warning only |

Neither is exactly right. On made-up prices whose path within each day is known, their error against the truth can be measured (75 markets of each kind):

| Error in the difference from `dawn`, in points a year | `yours` | `yours+limit` | `trail-10` |
|---|---|---|---|
| Main, steady markets | +0.2 | +0.5 | +0.5 |
| Main, rough markets | +1.3 | +2.8 | +2.0 |
| Strict, steady markets | −1.1 | −2.6 | +1.1 |
| Strict, rough markets | −4.4 | −9.7 | −7.2 |

So the main reading flatters these exits by up to about 3 points, and an exit has to win by more than that. The first plan for this test needed a win in both readings. That was dropped when this table showed how wrong the strict one is, still before any real price was used.

### A pretend account

As in `hold-v1`: at most 3 stocks with a quarter of the account in each, decided at the close and bought at the next open, strongest trend first among stocks that pass `trend-v1`. A stock sold that day isn't picked from that day's signal. The cost is 20 basis points per round trip, half on each side, and unused cash earns nothing. A stock is bought only if Dawn's own stop could be placed, so every exit gets the same choice of buys.

**200 lists.** Each exit runs on the same 200 random lists of 30 stocks (seeds 1 to 200), and each day's return is averaged across them.

### The comparison

`yours`, `yours+limit` and `trail-10` are each compared with `dawn`: the average daily difference in return, times 252, in percentage points a year. Its range is the average plus or minus 2.25 standard errors, clustered in blocks of 60 sessions.

### Checked first on made-up markets

75 stocks and 1,255 days each, with no trading cost. In "rough" markets volatility changes over time and some days are three times wilder.

`hold-v1`'s made-up markets moved in 6 jumps a day. A price could jump past a stop while the test still filled it at the stop, which made a loss limit look several points a year better than it is. These markets work out each day's high and low as if the price moved without a break.

**How often luck passes at least one of the three.** The width was raised in quarter steps from 1.96, until at most 5% of markets passed in every kind. 1.96 already met that, so the next step up was taken, as in `hold-v1`, and checked on new markets with 100 lists each:

| Market where nothing works | At 1.96 (25 lists) | At 2.25 (25 lists) | At 2.25, on new markets |
|---|---|---|---|
| Stocks grow alike | 2 of 300 | 1 of 300 | 0 of 100 |
| Some stocks simply grow faster | 1 of 300 | 0 of 300 | 0 of 100 |
| The same, and rough | 4 of 300 | 4 of 300 | 1 of 100 |
| Stocks grow alike, and rough | 0 of 300 | 0 of 300 | not repeated |

**Trading less is a real gain.** With the 20-basis-point cost added, 8 of 100 rough markets passed. That isn't only luck: `dawn` trades about twice to four times as often, so it pays more. The report shows each exit's return before cost too, so a pass that comes from lower cost can be recognised.

**What it can find.** A real effect was planted in rough markets: each day a stock's growth changes with its trend strength the day before (up to 4 units). 60 markets each, with 25 lists. Each cell is the average difference, then how many passed:

| Growth per unit of strength, a day | `yours` | `yours+limit` | `trail-10` |
|---|---|---|---|
| −0.20% (strong stocks fall back) | +43.4, 60 | +20.1, 59 | +7.2, 13 |
| −0.10% | +24.8, 60 | +11.4, 45 | +3.6, 2 |
| −0.05% | +14.0, 48 | +6.8, 15 | +2.5, 1 |
| +0.05% (strong stocks keep rising) | −9.2, 0 | +2.1, 0 | +6.0, 1 |
| +0.10% | −16.0, 0 | +6.8, 8 | +15.8, 52 |
| +0.15% | −12.2, 0 | +21.2, 57 | +33.2, 60 |

**What this means, before any result:**

- **An exit needs a large gain to pass:** roughly 7 to 10 points a year for an even chance, and more to pass reliably. A smaller real gain would usually be missed, so "none passes" is the likeliest result. It would mean there's no clear evidence of a gain, not that Dawn's exits are better.
- **The loss limit can't be judged by return here.** Where nothing works, adding it to `yours` changed the return by about 0 to 1 point a year.
- **Which exit is best depends on what prices do after a strong trend.** A rule that holds losers wins big if they recover and loses big if they don't.

### Command

`npm run research:exits`. It reads only the database, and it's deterministic: fixed seeds and fixed dates. The code is `src/lib/research/exit-v1.ts`.

## Verdict

An exit **passes** if the low end of its range against `dawn`, in the main reading, is above **+3 points a year**.

| Result | What follows |
|---|---|
| One passes | It gets its own plan before anything changes in Dawn. It needs the backtest gate to use the same exit |
| Several pass | The one with the largest average difference. An exact tie goes by the order in the table above |
| None passes | Dawn keeps its stop and target, and the 20-day sale comes back as [already decided](hold-v1-design.md#result) |

If the exit that passes isn't also ahead in the strict reading (low end above 0), the result says so: it then depends on the order of moves within a day, and that has to be settled with finer prices before anything is built on it.

Nothing is adopted automatically.

**Shown, and decides nothing:** the strict reading, returns before cost, worst drops, worst trades, the share of trades that lost more than 12%, `yours+limit` against `yours`, how often a stock sold by a trailing stop was above its earlier high within 21 trading days, calmer against jumpier stocks (split at the middle of `dawn`'s trades by ATR(14) over price), calendar years and SPY.

**A second way to buy, for reading only.** The same comparison runs on `trend-v2`'s `dip` signal: a stock above its 200-day average after a sharp short drop. It's closer to buying a fall in a rising stock by hand. It starts after 253 sessions, since the signal needs a year of prices.

## Bias and limitations

- **Stocks already used.** These prices have been used for 13 rules or versions before, so a pass here is weaker than one on fresh data.
- **Past winners.** Today's largest companies did well, so holding a loser looks safer than it is: few of these stocks fell and never came back. That favours `yours` and `hold-63` most.
- **No judgement.** A person sells on news, or keeps a winner longer when there's room to grow. The test follows fixed rules.
- **Strongest trend, not the agent.** The agent's own choices can't be replayed on old prices.
- **Three exits get a chance to pass,** and the width allows for that only in made-up markets. Real ones are messier.
- **Fills are assumed exact in the main reading.** A real stop often fills a little worse. `dawn` sells more often, so ignoring this helps `dawn` if anything.
- **Left out:** taxes, dividends, whole shares, the per-trade risk limit, the daily loss limit, wash sales and the block on buying before earnings.
- **One stretch of history.** Five years hold only about 20 blocks of 60 sessions.
- **Trying other percentages after this** would be tuning. It needs a new note.

## Result

Run on 2026-12-23 with `npm run research:exits`, after this note was merged ([PR #58](https://github.com/Billyye4/dawn-trader/pull/58)), with everything above this section and the code unchanged since. It ran twice, with identical output. All 75 stocks were used, over 1,205 trading days from 2022-03-03 to 2026-12-18.

A second program, written separately from this note's rules, gave the same returns, exit counts, worst drops and ranges (168 numbers). It read the same stored prices, so it can't show whether those are right.

| Exit | Return a year, average (9 in 10 lists) | Before cost | Worst drop, middle list | Trades a year | Days held | In stocks |
|---|---|---|---|---|---|---|
| `dawn` | +7.51% (−2.37% to +17.91%) | +11.17% | −21.59% | 67.2 | 11.1 | 67.5% |
| `yours` | +8.28% (−0.11% to +18.06%) | +9.13% | −20.14% | 15.8 | 48.4 | 72.3% |
| `yours+limit` | +3.68% (−4.14% to +11.61%) | +4.77% | −23.55% | 21.2 | 35.8 | 73.1% |
| `trail-10` | +1.91% (−6.06% to +11.21%) | +3.05% | −25.78% | 22.6 | 33.7 | 73.9% |
| `hold-63`, shown only | +8.08% (−1.28% to +20.65%) | +8.75% | −22.67% | 12.5 | 63.0 | 73.9% |
| SPY, for reading only | +11.20% | | −22.75% | | | 100% |

| Against `dawn`, in points a year | Main (range) | Low end above +3 | Passes | Strict (range) |
|---|---|---|---|---|
| `yours` | +0.61 (−5.25 to +6.48) | No | No | +0.58 (−5.34 to +6.50) |
| `yours+limit` | −3.83 (−9.35 to +1.70) | No | No | −4.93 (−10.90 to +1.05) |
| `trail-10` | −5.51 (−11.23 to +0.21) | No | No | −5.57 (−11.19 to +0.05) |

| Average return | 2022 (from March) | 2023 | 2024 | 2025 | 2026 (to 18 December) |
|---|---|---|---|---|---|
| `dawn` | −6.72% | +17.62% | +12.30% | +9.62% | +7.38% |
| `yours` | −1.51% | +12.43% | +17.83% | +10.34% | +3.59% |
| `yours+limit` | −8.70% | +7.74% | +17.41% | +3.41% | +1.56% |
| `trail-10` | −12.30% | +6.84% | +12.91% | +4.34% | +1.13% |
| `hold-63` | −0.18% | +26.19% | +13.04% | +4.87% | +0.39% |
| SPY | −12.67% | +24.29% | +23.30% | +16.35% | +6.67% |

**Verdict: none passes.** Dawn keeps its stop and target, and the 20-day sale comes back to the exit monitor in a separate change that needs its own approval.

What it means:

- **`yours` against `dawn` is "can't tell".** The difference is under a point, and before cost `yours` was behind: it catches up by trading a quarter as often. As stated in advance, a gain smaller than 7 to 10 points would usually be missed.
- **The two exits with a loss limit did worse,** though neither range is wholly below zero.

Shown for reading only, so none of this is a verdict:

| Trades, each counted once | Lost more than 12% | Worst trade | Above the earlier high within 21 days of a trailing-stop sale (calmer, jumpier) |
|---|---|---|---|
| `dawn` | 1.2% of 8,558 | −30.36% | |
| `yours` | 10.2% of 4,152 | −51.40% | 53.3% (43.5%, 58.6%) |
| `yours+limit` | 1.0% of 4,787 | −20.00% | 52.4% (42.7%, 57.8%) |
| `trail-10` | 0.2% of 4,134 | −19.24% | 26.3% (14.9%, 34.4%) |

- **The 10% limit cost about 4.4 points a year** (−8.06 to −0.83). Looked at after the run, with the second program: 60% of the stocks it sold were above that price when `yours` sold them, by 3.5% on average over all of them. But without the limit, 11% of those same trades lost more than 20%.
- **That isn't evidence against loss limits.** This list is today's large companies, so it leaves out most stocks that fell and never came back, which are what a limit is for.
- **A 5% trailing stop is tight for these stocks.** More than half were soon above their earlier high.
- **Buying dips instead** (2022-12-21 to 2026-12-18): `yours` was 5.93 points ahead of `dawn`, with a range of −2.81 to +14.68. That's "can't tell" too.
- **Every exit trailed SPY,** with about a quarter or more of the money in cash that earned nothing.
- **`dawn` earned more here than `sell-at-20` did in `hold-v1`** (+5.29%). The trades are the same. The difference is the better price when a stock opens past its target.

The learn group has now been seen for these four exits as well, 17 rules or versions in all, and any new design must say so. Rerunning this with other percentages would be tuning. A new question needs a new version and a new note.
