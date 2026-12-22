# Agent research mode check

Version: `agent-research-mode-v1`. Written 2026-12-21, before research mode was turned on and before any research-mode run existed.

## Question

Do the research agent's picks, made from stocks that passed Dawn's quant screen but failed its backtest gate, beat the top-score and random baselines drawn from the same stocks, on the 5-session excess return over SPY?

Why it's asked: `validation-v1` can't pass any stock (see [validation-v2.md](validation-v2.md)), so the agent's normal runs are all skipped and no track record builds. On 2026-12-19 rule research was paused until the agent had one. Research mode gives the agent something to choose from, so that record can start. This check says in advance how it will be read.

## Data

- **Runs:** research-mode agent runs only (`AgentRun.candidatePolicy = "screen-only"`, prompt `suggestions-v3`), from the first one after `DAWN_AGENT_RESEARCH_MODE` is turned on. Gated runs are never included, and nothing from before is.
- **Symbols:** the watchlist as it stands (10 stocks on 2026-12-21). Each run's candidates are the stocks that passed that morning's screen but failed the gate, with a fresh quote. The set is frozen in the run's stored context.
- **Pairs:** each agent pick and the top-score and random picks recorded with it (same run, same `pairIndex`). Repeats are allowed, as they are today.
- **Scores:** the existing `SuggestionScore` rows, with no change to how they're computed ([phase-4-agent.md](phase-4-agent.md#scoring-policy)).
- **What's already been seen:** nothing. No research-mode run has happened.
- **Note, 2026-12-21:** scheduled runs now skip market holidays. This isn't expected to change what gets scored, because a run on a closed day would already have been skipped for old prices. When this was written there had been one research-mode run, which failed before reaching the model and made no picks.
- **Note, 2026-12-21 (dollar view):** the Agent page and Today now also show the 5-session scores as pretend dollars. When this was written no pick had been recorded or scored. The dollars don't count toward the verdict, and nothing in the data, method or verdict below changed.
- **Note, 2026-12-21 (rule research):** the user ended the pause on rule research, so [trend-v2-design.md](trend-v2-design.md) goes ahead without waiting for this check. No pick had been recorded or scored when this was written. This check's data, method, verdict and dates are unchanged.
- **Note, 2026-12-22 (starting prices):** a bug made scheduled runs ignore most of the quotes fetched right before them and use older stored ones, up to an hour old. It's fixed, so picks and SPY start from prices seconds old, as this check assumed. No pick had been recorded or scored when this was written, so nothing already collected changes, and neither do the method or verdict.

## Method

- **Unchanged:** the screen (`trend-v1`), the gate (`validation-v1`), the prompt (`suggestions-v3`), the baselines and the scoring.
- **Measured at the 5-session horizon:**
  1. the agent picks' mean excess return over SPY;
  2. the mean paired difference: agent minus top score;
  3. the mean paired difference: agent minus random.
- **Uncertainty:** 95% intervals clustered by session date (average within each date, then a t-interval over the dates). These are reported and do not decide the verdict.
- **20 sessions:** the same numbers are reported for 20 sessions; they don't count toward the verdict.
- **When:** once 40 agent picks have a 5-session score, or on 2027-02-15, whichever comes first. With fewer than 10 scored picks by then, the result is "not enough data" and no verdict is given.
- **How it's run:** a read-only query over `Suggestion` and `SuggestionScore`, written when the check is run. There is no randomness in the analysis; the random baseline's seed is already stored with each run.

## Verdict

A pass needs all three:

1. The agent's mean 5-session excess return is above 0.
2. The mean paired difference against top score is above 0.
3. The mean paired difference against random is above 0.

**What each verdict leads to.** A pass is weak evidence by design: it says the agent's judgment may add something worth keeping in the study. It adopts nothing:
- it never makes a stock eligible;
- it never changes the gate, the screen or a limit;
- it never sends a research-mode pick toward an order.

It feeds the `trend-v2` / `validation-v2` decision that was paused on 2026-12-19. A fail says the agent's picks among gate-failing stocks are no better than simple rules, which argues for spending effort on the rules rather than the agent. Either way this version is then closed.

## Bias and limitations

- **Few symbols, overlapping windows.** About 10 watchlist stocks, often the same ones day after day, and 5-session windows from consecutive days overlap. The picks aren't independent; clustering by date only partly answers this.
- **The same set for all three.** The baselines come from the same 1–5 stocks as the agent's pick, so with few candidates the three often coincide. That makes differences small, and counts are reported so it shows.
- **The market's direction.** A rising market lifts everything; excess over SPY answers part of this, not sector moves.
- **Abstentions.** The agent may abstain, and abstentions aren't scored. If it picks only on the days it feels sure, the picks are a selected sample. The number of abstentions is reported with the result.
- **The gate failed for a reason.** These stocks failed `validation-v1`, which is very strict. Nothing here says that gate is right or wrong.
- **Prices, not trades.** Scores use observed prices: no spread, slippage, fees, dividends or tax.

## Result

**Closed without running, 2026-12-22.** Replaced by [`agent-research-mode-v2`](agent-research-mode-v2.md) before any pick had been saved, so nothing was measured. The "top score" comparison didn't work: every stock that passes the screen scores 100, so it was always a tie, settled alphabetically. v2 uses the strongest trend instead.

<!--
After the run, replace "Not run yet." with: the date, the query, the numbers
(tables), each condition's yes or no, the verdict exactly as the rules above
give it, and what it means in plain words. Then mark the note closed.
-->
