# Agent research mode check, version 2

Version: `agent-research-mode-v2`. Written 2026-12-22, before any agent pick had been saved or scored. It replaces [`agent-research-mode-v1`](agent-research-mode.md), which was never run.

## Why there's a second version

v1 compared the agent with the "top score" stock, and that comparison didn't work:

- **It was always a tie.** `trend-v1`'s score is the share of its 3 rules a stock passes, so every stock that passes scores 100. "Top score" was just the first symbol alphabetically.
- **It repeated.** When the agent picked 2 or 3 stocks, each was compared with that same one.
- **It counted picks that can't show anything.** When only one stock passes the screen, the agent and both comparisons must all pick it, so their difference is always exactly 0.

When this was written there had been three agent runs: two were skipped and one failed before reaching the model. No pick existed, so the change can't have been steered by results.

**What changed from v1:** the "top score" comparison is now "strongest trend", the paired differences leave out picks that had no choice, and a verdict needs at least 10 scored picks that had one. Everything else is the same.

## Question

Do the research agent's picks, made from stocks that passed Dawn's quant screen but failed its backtest gate, beat the strongest-trend and random picks drawn from the same stocks, on the 5-session excess return over SPY?

## Data

- **Runs:** research-mode agent runs only (`AgentRun.candidatePolicy = "screen-only"`, prompt `suggestions-v3`) whose picks were saved with a `strongest_trend` comparison. A run saved by an older version of Dawn, with a `top_score` comparison, is left out and counted in the result.
- **Symbols:** the watchlist as it stands (10 stocks on 2026-12-22). Each run's candidates are the stocks that passed that morning's screen but failed the gate, with a fresh quote. The set is frozen in the run's stored context.
- **Pairs:** each agent pick and the strongest-trend and random picks recorded with it (same run, same `pairIndex`).
- **A pick had a choice** when its run's stored context has at least 2 candidates.
- **Scores:** the existing `SuggestionScore` rows ([phase-4-agent.md](phase-4-agent.md#scoring-policy)).
- **What's already been seen:** no scores. The stored screens were read to confirm the tie and count how many stocks pass (0 to 3 per screen so far), and the strength of those stocks was looked at once. What their prices did afterwards wasn't compared with it.

## The strongest-trend rule

- **Strength** is (price − 50-day average) ÷ ATR(14): how far the stock is above its average, in its own usual daily swings. The price is the quote the run froze; the average and ATR come from that morning's screen. All three are in the run's stored context, so any pick can be worked out again.
- **Order:** strongest first, exact ties by symbol, and a stock with a missing value last.
- **Pairing:** the agent's first pick goes with the strongest stock, its second with the second strongest, and so on.
- **Why this rule:** it's one line, it needs no new data, and it's the plainest reading of what a trend screen looks for. It hasn't been tested as a strategy, and no other rule was tried. It's there for the agent to beat, not to trade.

The agent isn't told about it, and the order of the candidate list it sees doesn't change.

## Method

- **Unchanged:** the screen (`trend-v1`), the gate (`validation-v1`), the prompt (`suggestions-v3`), the random pick and the scoring.
- **Measured at the 5-session horizon:**
  1. the agent picks' mean excess return over SPY, over all scored picks;
  2. the mean paired difference, agent minus strongest trend, over picks that had a choice;
  3. the mean paired difference, agent minus random, over picks that had a choice.
- **Uncertainty:** 95% intervals clustered by session date (average within each date, then a t-interval over the dates). These are reported and do not decide the verdict.
- **20 sessions:** the same numbers are reported for 20 sessions; they don't count toward the verdict.
- **When:** once 40 agent picks have a 5-session score, or on 2027-02-15, whichever comes first. With fewer than 10 scored picks that had a choice by then, the result is "not enough data" and no verdict is given.
- **How it's run:** a read-only query over `Suggestion`, `SuggestionScore` and the runs' stored contexts, written when the check is run. There is no randomness in the analysis; the random pick's seed is already stored with each run.

## Verdict

A pass needs all three:

1. The agent's mean 5-session excess return is above 0.
2. The mean paired difference against strongest trend is above 0.
3. The mean paired difference against random is above 0.

**What each verdict leads to.** The same as in v1. A pass is weak evidence by design and adopts nothing: it never makes a stock eligible, never changes the gate, the screen or a limit, and never sends a research-mode pick toward an order. A fail says the agent's picks among gate-failing stocks are no better than simple rules, which argues for spending effort on the rules rather than the agent. Either way this version is then closed.

## Bias and limitations

- **Few symbols, overlapping windows.** About 10 watchlist stocks, often the same ones day after day, and 5-session windows from consecutive days overlap. The picks aren't independent; clustering by date only partly answers this.
- **Small sets.** With 2 or 3 candidates the agent and its comparisons often land on the same stock. If the agent picks every candidate, its picks and the strongest-trend picks are the same stocks in a different order, so their differences cancel out. The result reports how many picks had a choice, how many matched, and how many runs picked every candidate.
- **Strongest trend is one arbitrary rule.** Beating it doesn't mean the agent beats every simple rule.
- **The market's direction.** A rising market lifts everything; excess over SPY answers part of this, not sector moves.
- **Abstentions.** The agent may abstain, and abstentions aren't scored. If it picks only on the days it feels sure, the picks are a selected sample. The number of abstentions is reported with the result.
- **The gate failed for a reason.** These stocks failed `validation-v1`, which is very strict. Nothing here says that gate is right or wrong.
- **Prices, not trades.** Scores use observed prices: no spread, slippage, fees, dividends or tax.

## Result

**Closed without running, 2026-12-22.** Replaced by [`agent-research-mode-v3`](agent-research-mode-v3.md) before any pick had been saved, so nothing was measured. The watchlist grew from 10 stocks to 30, and v3 says which runs count and asks for picks from at least 20 different days.

<!--
After the run, replace "Not run yet." with: the date, the query, the numbers
(tables), each condition's yes or no, the verdict exactly as the rules above
give it, and what it means in plain words. Then mark the note closed.
-->
