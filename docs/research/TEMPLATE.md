# Pre-registration template

Copy this file to `docs/research/<name>.md` for any research that could change a rule, a prompt, the validation gate or a list of symbols. Fill in everything above **Result**, then commit and push it **before** fetching or looking at the data it uses. The commit date on GitHub is the public proof that the rules came first. [trend-v1-cross-check.md](trend-v1-cross-check.md) is a worked example.

Why: with enough tries, some setting always looks good by luck. Fixing the question, the data and the pass mark in advance means the result can't be steered, even without meaning to.

---

# <Rule or question> <check name>

Version: `<name-v1>`. Written <date>, before any of its data was fetched or looked at.

## Question

One question, answerable yes or no. Example: "Does `trend-v1` have an edge on symbols Dawn has never examined?"

## Data

- **Symbols:** which ones, how they were chosen, and the frozen list's version (for example `universe-v1`). Which half: learn (for designing) or test (for checking, once).
- **Dates:** the period, and where any learn/test cut falls.
- **What's already been seen:** any of this data looked at before, and by which earlier check.

## Method

- The rule, prompt or gate under test, by version, unchanged.
- Fills, costs and exits (name the config, for example `validation-v1`'s).
- The statistics: what is measured (for example mean net return per trade), how uncertainty is measured (for example a 95% interval clustered by entry week), and any baseline (for example 200 seeded random-entry runs with the same exits).
- The command that runs it, and that it's deterministic (seeds fixed).

## Verdict

The pass mark, written as conditions that are each plainly true or false. Every condition must hold for a pass. Example:

1. The lower bound of the 95% interval is above 0.
2. The mean is above the random baseline's 95th percentile.
3. The mean excess over SPY is above 0.

**What each verdict leads to.** A pass leads to the next stage (for example the forward test); it never adopts anything by itself. A fail closes this version of the question.

## Bias and limitations

What could make the result look better or worse than it is (survivorship, a rising market, overlap with data used to design the rule), and how the method answers each, or doesn't.

## Result

Not run yet.

<!--
After the run, replace "Not run yet." with: the date, the command, the numbers
(tables), each condition's yes or no, the verdict exactly as the rules above
give it, and what it means in plain words. Then mark the note closed: running
it again with changed settings would be tuning. A new question gets a new
version and a new note.
-->
