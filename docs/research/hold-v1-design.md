# hold-v1 design run

Version: `hold-v1-design`. Written 2026-12-22, before any of the three versions below was run on real prices. No price has to be fetched for it: the learn group's are already stored.

## Question

When a stock has hit neither its stop nor its target after 20 trading days, does holding it, or swapping it for a stronger stock, earn more than selling it?

The backtest sells at 20 days. Dawn holds, by a decision made on 2026-12-22 without a test. Swapping was suggested the same day and isn't built. If neither does better, the 20-day sale comes back.

This compares ways to sell. It can't show that Dawn makes money: `trend-v1`'s buys [haven't beaten SPY](trend-v1-cross-check.md).

## Data

- **Symbols:** the 75 learn stocks of `universe-v2` (`LEARN_V2` in `src/lib/research/universe.ts`). The code refuses any other symbol, so the 75 test stocks stay unused.
- **Dates:** completed daily bars from 2021-12-20 through 2026-12-18. Nothing outside those dates is used. The first 50 sessions only warm up the screen.
- **Too little history:** a stock joins once it has the 50 bars the screen needs. A stock with no stored prices at all stops the run.
- **What's already been seen:**
  - The learn stocks' prices were used to measure ten rules: `trend-v1` (on 25 of them), six in [`trend-v2`](trend-v2-design.md) and three in [`earnings-v1`](earnings-v1-design.md).
  - `trend-v1` with the 20-day sale is one of the three versions here. Its results on 50 stocks are known, per trade: 493 of 2,425 trades ended at the 20-day sale. What those stocks did afterwards has not been looked at.

## Method

### The three versions

Buys, stops, targets and costs are the same. Only day 20 differs, counting the day of purchase as day 1.

| Version | On day 20, if neither the stop nor the target was hit |
|---|---|
| `sell-at-20` | Sell at that day's close |
| `hold` | Keep it until the stop or target |
| `swap` | Keep it, unless all 3 places are full and a stronger stock is waiting. Then sell the weakest stock held 20 days or more at the next open, and buy the stronger one at the same open |

- **Stronger** means a higher trend strength: how far the price is above its 50-day average, divided by ATR(14), the stock's usual daily move (`trendStrength`). It's the measure Dawn already uses for its strongest-trend comparison. The waiting stock must pass `trend-v1` that day, and the strengths must differ.
- `swap` looks again at every close after day 20, and makes at most one swap a day.
- If either stock has no price at the next open, the swap doesn't happen.

### A pretend account

Holding ties up a place that another stock could use. An average per trade hides that, so each version runs a whole account:

- **Places:** at most 3 stocks, with a quarter of the account's value in each, as in Dawn's limits.
- **Buys:** decided at the close among stocks that pass `trend-v1`, strongest first, and bought at the next open. A stock sold that day isn't picked from that day's signal.
- **Exits:** stop at 2 × ATR(14) and target at 3 × ATR(14) from the entry. A gap past the stop fills at the open, a gap past the target fills at the target, and a stop comes before a target on the same day. On the day of purchase only a loss of twice the stop distance sells.
- **Cost:** 20 basis points per round trip, half on each side.
- **Unused cash** earns nothing. Stocks still held at the end count at their last price.

**200 lists.** One account's result is mostly luck, so each version runs on 200 random lists of 30 stocks (seeds 1 to 200), the size of the watchlist. All versions use the same lists, and each day's return is averaged across them.

### The comparison

`hold` and `swap` are each compared with `sell-at-20`: the average daily difference in return over the same days, times 252, in percentage points a year. Its range is the average plus or minus 2.75 standard errors, clustered in blocks of 60 sessions.

**Why 2.75.** The usual 1.96 was too narrow on made-up prices. The range was widened in quarter steps until, in each kind of market where nothing works, at most 5% of markets passed either version. 2.5 only just met that (10 of 200), so the next step up was taken. Then it was fixed and checked on new markets.

### Checked first on made-up markets

75 stocks and 1,255 days each, with 100 lists instead of 200. In "rough" markets volatility changes over time and some days are three times wilder.

| Market where nothing works | Passed at 1.96 | At 2.5 | At 2.75 | At 2.75, on new markets |
|---|---|---|---|---|
| Stocks grow alike | 19 of 200 | 10 of 200 | 6 of 200 | 0 of 100 |
| Some stocks simply grow faster | 11 of 200 | 3 of 200 | 2 of 200 | 0 of 100 |
| The same, and rough | 24 of 200 | 9 of 200 | 7 of 200 | 0 of 100 |

Then a real effect was planted in rough markets: each day a stock's growth changes with its trend strength the day before (up to 4 units). 40 markets each:

| Growth per unit of strength, a day | `hold`: average difference | `hold` passed | `swap`: average difference | `swap` passed |
|---|---|---|---|---|
| −0.02% (strong stocks fall back a little) | +1.7 points a year | 6 | −0.2 | 0 |
| −0.05% | +3.4 | 25 | −0.4 | 0 |
| −0.10% | +6.2 | 38 | −0.5 | 0 |
| +0.02% (strong stocks keep rising a little) | −0.2 | 0 | +0.1 | 1 |
| +0.05% | −1.1 | 0 | +0.2 | 1 |
| +0.10% | −1.3 | 0 | +0.3 | 3 |

**What this means, before any result:**

- **`hold` needs a large gain to pass,** of roughly 3 to 4 points a year. A smaller real gain would usually be missed.
- **`swap` will almost certainly not pass, even if the idea is right.** It ended only about 8 of 90 trades a year in these markets, because most stocks reach their stop or target first. Even where strong stocks kept rising, it gained about 0.3 points a year and passed 3 times in 40.
- So "neither passes" is the likeliest result, and it means there's no evidence of a gain, not that holding or swapping is worse.

### Command

`npm run research:hold`. It reads only the database, and it's deterministic: fixed seeds and fixed dates. The code is `src/lib/research/hold-v1.ts`.

## Verdict

A version **passes** if both hold:

1. its average difference from `sell-at-20` is above 0;
2. the low end of its range is above 0.

| Result | What follows |
|---|---|
| `hold` passes | Dawn stays as it is. The backtest gate needs a version without the 20-day sale |
| `swap` passes | The swap gets its own plan before anything is built |
| Both pass | The one with the larger average difference. An exact tie goes to `hold`, which is simpler |
| Neither passes | The 20-day sale comes back to the exit monitor, in a separate change. The gate then describes what Dawn does again |

Nothing is adopted automatically: each needs its own approval. The rest of the report (yearly returns, worst drops, calendar years, SPY) describes the result and doesn't decide it.

## Bias and limitations

- **Stocks already used.** These prices have been used for ten rules before, so a pass here is weaker than one on fresh data.
- **Past winners.** Today's largest companies did well, so every version's return looks better than it should. The comparison shares that, but holding longer could gain a little more from it.
- **Strongest trend, not the agent.** The agent's own choices can't be replayed on old prices.
- **Left out:** taxes, dividends, whole shares, the per-trade risk limit, the daily loss limit, wash sales and the block on buying before earnings. They apply to all three versions, though not always equally: more trades mean more short-term tax.
- **Daily bars** can't show the order of moves within a day.
- **One stretch of history.** Five years hold only about 20 blocks of 60 sessions, and real markets are messier than the made-up ones, so a lucky pass may be likelier than the table suggests.
- **Trying another swap timing after this** would be tuning. It needs a new note.

## Result

Run on 2026-12-22 with `npm run research:hold`, after this note was merged ([PR #55](https://github.com/Billyye4/dawn-trader/pull/55)), with everything above this section and the code unchanged since. It ran twice, with identical output. All 75 stocks were used, over 1,205 trading days from 2022-03-03 to 2026-12-18.

A second program, written separately from this note's rules, gave the same yearly returns, exit counts and ranges. It read the same stored prices, so it can't show whether those are right.

| Version | Return a year, average (9 in 10 lists) | Worst drop, middle list | Trades a year | Days held | Trading cost a year |
|---|---|---|---|---|---|
| `sell-at-20` | +5.29% (−3.72% to +14.36%) | −22.14% | 67.2 | 11.1 | 3.34% |
| `hold` | +1.08% (−7.20% to +10.50%) | −25.52% | 53.6 | 14.0 | 2.66% |
| `swap` | +4.72% (−4.07% to +14.10%) | −22.18% | 66.1, of which 11.6 ended in a swap | 11.5 | 3.29% |
| SPY, for reading only | +11.20% | −22.75% | | | |

| Against `sell-at-20` | Difference a year, in points (range) | 1. Above 0 | 2. Low end above 0 | Passes |
|---|---|---|---|---|
| `hold` | −4.15 (−8.53 to +0.22) | No | No | No |
| `swap` | −0.53 (−1.68 to +0.62) | No | No | No |

| Average return | 2022 (from March) | 2023 | 2024 | 2025 | 2026 (to 18 December) |
|---|---|---|---|---|---|
| `sell-at-20` | −6.89% | +14.63% | +8.20% | +8.61% | +4.21% |
| `hold` | −8.40% | +9.94% | +6.50% | −2.48% | +2.95% |
| `swap` | −7.39% | +14.60% | +7.95% | +7.14% | +3.81% |
| SPY | −12.67% | +24.29% | +23.30% | +16.35% | +6.67% |

**Verdict: neither passes.** The 20-day sale comes back to the exit monitor, in a separate change that needs its own approval. Until that's built, Dawn still holds until the stop or target.

What it means:

- **Holding did worse, though the range just reaches zero.** It trailed in all five calendar years, but 2025 alone made up more than half of the gap. Without 2025 the difference would have been about −2.4 points a year. That's strong evidence against holding, not proof.
- **Waiting didn't pay.** Looked at after the run, with the second program: stocks kept past day 20 and sold later were held about 14 more trading days, and ended 0.6% below their day-20 close on average. 51% of them hit the stop and 49% the target. Meanwhile they took up places, so `hold` made fewer trades.
- **Swapping is closer to "can't tell".** As stated in advance, this test would rarely pass a swap even if the idea were right. It frees a stalled stock's place much as the 20-day sale does, and choosing when to do it by strength added nothing here.
- **The 20-day sale is only the best of these three.** All three trailed SPY, so this says nothing in favour of `trend-v1`'s buys. The accounts also usually kept a quarter or more of their money in cash, which earned nothing, so the gap to SPY isn't a like-for-like comparison.

The learn group has now been seen for these three versions as well, and any new design must say so. Rerunning this one with changed settings, such as another day or another swap timing, would be tuning. A new question needs a new version and a new note.
