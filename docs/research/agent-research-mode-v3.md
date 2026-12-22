# Agent research mode check, version 3

Version: `agent-research-mode-v3`. Written 2026-12-22, before any agent pick had been saved or scored. It replaces [`agent-research-mode-v2`](agent-research-mode-v2.md), which was never run.

## Why there's a third version

The watchlist grew from 10 stocks to 30, and v2 was written for 10.

- **Why it grew.** A pick shows something only when at least 2 stocks pass the screen. Over the 501 sessions from 2024-12-19 to 2026-12-18, the 10-stock list had 2 or more on 38% of days, and these 30 would have had them on 83%. Those are counts of stocks passing the screen. What prices did next wasn't looked at.
- **Picks can now come faster than days.** With up to 3 picks a run and 2 runs a day, v2's 40 picks could come from under two weeks and mostly measure those two weeks. So v3 also asks for 20 different days.

When this was written there had been four agent runs: three were skipped and one failed before reaching the model. No pick existed, so the change can't have been steered by results.

**What changed from v2:** the stocks, which runs count, and how many different days are needed. The comparisons, the three conditions and the scoring are the same.

## Question

Do the research agent's picks, made from stocks that passed Dawn's quant screen but failed its backtest gate, beat the strongest-trend and random picks drawn from the same stocks, on the 5-session excess return over SPY?

## Data

- **Runs:** research-mode agent runs only (`AgentRun.candidatePolicy = "screen-only"`, prompt `suggestions-v3`) whose picks were saved with a `strongest_trend` comparison. Each run's screen must have covered all 30 stocks below. Runs that don't fit, including any made before the watchlist grew, are left out and counted in the result.
- **The 30 stocks** (`CHECK_STOCKS` in `src/lib/research/universe.ts`):
  - the 10 already watched: AAPL, AMD, ANT, GOOGL, META, MRVL, MSFT, MU, NVDA, SNDK;
  - 20 added: AMZN, TSLA, LLY, WMT, ORCL, XOM, COST, HD, PG, BAC, KO, CVX, WFC, PM, CRM, GS, AXP, MCD, RTX, INTU.
- **How the 20 were chosen:** they're the first 20 of `LEARN_V2`, a list ordered by company size and frozen on 2026-12-21. Earlier rule tests had already used them, so the 75 stocks held back for a later test stay unseen, and Dawn refuses to add those to the watchlist.
- **If the watchlist changes:** stocks added later are allowed, and the result says how many picks came from them. If one of the 30 is removed, runs stop counting until it's back.
- **Candidates:** each run's candidates are the stocks that passed that morning's screen but failed the gate, with a fresh quote. The set is frozen in the run's stored context.
- **Pairs:** each agent pick and the strongest-trend and random picks recorded with it (same run, same `pairIndex`).
- **A pick had a choice** when its run's stored context has at least 2 candidates.
- **Scores:** the existing `SuggestionScore` rows ([phase-4-agent.md](phase-4-agent.md#scoring-policy)).
- **What's already been seen:** no scores. How often stocks pass the screen was counted, as above, and the strength of a few that passed was looked at once. What their prices did afterwards wasn't compared with either. The 20 added stocks' price history was used by the rule tests, which measured rules and not the agent.

## The strongest-trend rule

- **Strength** is (price − 50-day average) ÷ ATR(14): how far the stock is above its average, in its own usual daily swings. The price is the quote the run froze; the average and ATR come from that morning's screen. All three are in the run's stored context, so any pick can be worked out again.
- **Order:** strongest first, exact ties by symbol, and a stock with a missing value last.
- **Pairing:** the agent's first pick goes with the strongest stock, its second with the second strongest, and so on.
- **Why this rule:** it's one line, it needs no new data, and it's the plainest reading of what a trend screen looks for. It hasn't been tested as a strategy, and no other rule was tried. It's there for the agent to beat, not to trade.

The agent isn't told about it, and the order of the candidate list it sees doesn't change.

## Method

- **Unchanged:** the screen (`trend-v1`), the gate (`validation-v1`), the prompt (`suggestions-v3`), the random pick, the scoring and the $0.50 cap on each run. A run may now take 30 turns and 5 minutes instead of 12 and 3, so that it can read about more stocks.
- **Measured at the 5-session horizon:**
  1. the agent picks' mean excess return over SPY, over all scored picks;
  2. the mean paired difference, agent minus strongest trend, over picks that had a choice;
  3. the mean paired difference, agent minus random, over picks that had a choice.
- **Uncertainty:** 95% intervals clustered by session date (average within each date, then a t-interval over the dates). These are reported and do not decide the verdict.
- **20 sessions:** the same numbers are reported for 20 sessions; they don't count toward the verdict.
- **When:** once 40 agent picks from at least 20 different days have a 5-session score, or on 2027-02-15, whichever comes first. A pick's day is its run's session date. With fewer than 10 scored picks that had a choice, or picks from fewer than 10 different days, by then, the result is "not enough data" and no verdict is given.
- **How it's run:** a read-only query over `Suggestion`, `SuggestionScore` and the runs' stored contexts, written when the check is run. There is no randomness in the analysis; the random pick's seed is already stored with each run.

## Verdict

A pass needs all three:

1. The agent's mean 5-session excess return is above 0.
2. The mean paired difference against strongest trend is above 0.
3. The mean paired difference against random is above 0.

**What each verdict leads to.** The same as in v1 and v2. A pass is weak evidence by design and adopts nothing: it never makes a stock eligible, never changes the gate, the screen or a limit, and never sends a research-mode pick toward an order. A fail says the agent's picks among gate-failing stocks are no better than simple rules, which argues for spending effort on the rules rather than the agent. Either way this version is then closed.

## Bias and limitations

- **Related stocks, overlapping windows.** The 30 are all large US companies that tend to move together, the same ones can pass day after day, and 5-session windows from consecutive days overlap. The picks aren't independent; clustering by date only partly answers this.
- **Today's winners.** The 20 were picked by today's size, so they've done well already. That doesn't favor the agent over the comparisons, which choose from the same stocks, but it can flatter the first condition, the excess over SPY.
- **Missed runs.** A run is skipped or fails if the monthly budget, the $0.50 cap or the time limit gets in the way, and busy days with many candidates cost the most. The result reports how many runs were lost and why.
- **Small sets.** With 2 or 3 candidates the agent and its comparisons often land on the same stock. If the agent picks every candidate, its picks and the strongest-trend picks are the same stocks in a different order, so their differences cancel out. The result reports how many picks had a choice, how many matched, and how many runs picked every candidate.
- **Strongest trend is one arbitrary rule.** Beating it doesn't mean the agent beats every simple rule.
- **The market's direction.** A rising market lifts everything; excess over SPY answers part of this, not sector moves.
- **Abstentions.** The agent may abstain, and abstentions aren't scored. If it picks only on the days it feels sure, the picks are a selected sample. The number of abstentions is reported with the result.
- **The gate failed for a reason.** These stocks failed `validation-v1`, which is very strict. Nothing here says that gate is right or wrong.
- **Prices, not trades.** Scores use observed prices: no spread, slippage, fees, dividends or tax.

## Result

Not run yet.

<!--
After the run, replace "Not run yet." with: the date, the query, the numbers
(tables), each condition's yes or no, the verdict exactly as the rules above
give it, and what it means in plain words. Then mark the note closed.
-->
