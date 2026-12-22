# Practice answers check

Version: `practice-answers-v1`. Written 2026-12-21, before the first practice answer was given.

## Question

Do the research-mode picks you answer Yes to beat the ones you answer No to, on the 5-trading-day return over SPY?

Why it's asked: every entry will need your approval. This shows whether your judgement adds anything to the agent's picks before real money depends on it.

## Data

- **Picks:** the agent's own research-mode suggestions that you answered Yes or No in the inbox before they expired (`PracticeAnswer`). Baseline picks, gated picks and unanswered picks aren't included.
- **Answers are final.** Each pick takes one answer, it can't be changed, and none is accepted once the pick expires.
- **What's already been seen:** no practice answer existed when this was written.

## Method

- **Start:** the daily close on the day the answer was due. That's the day the pick was made, or the next trading day if it was made after the close. The price at the time of the suggestion isn't used: answering at 3:55 PM would then let you see most of the day first.
- **End:** the daily close 5 trading days later, counted on the benchmark's own daily prices.
- **Measured:** the stock's return minus the benchmark's (SPY) over those days. No costs, stops or targets.
- **Missing prices:** a pick with either price missing stays pending. It's never filled in with a guess.
- **Repeats:** the same stock, day and answer counts once, because the morning and midday runs often pick the same stock.
- The code is `src/lib/approvals/practice.ts`, and the Agent page shows the result.

## Verdict

None is drawn until both groups have at least 10 scored picks; until then the page says "too few to judge". After that it shows both averages with no pass or fail. Ten picks each is still a small sample, so a small gap is most likely luck.

**What it leads to.** Nothing automatic. It never changes a limit, the prompt, the agent's scores or what can be approved.

## Bias and limitations

- You see the agent's reasons first, so this measures your judgement on top of the agent's, not on its own.
- You can answer close to the market close, knowing that day's news. Starting at the close removes that day's gain, not what the news says about later days.
- You choose which picks to answer. Skipped picks aren't counted.
- Picks from the same day move together, so 10 picks hold less information than 10 independent ones.

## Result

Not enough answers yet.
