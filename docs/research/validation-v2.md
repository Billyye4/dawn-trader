# Validation v2 protocol (draft)

**Status: draft, not frozen.** Drafted 2026-12-19. Nothing in this file applies until it's frozen: the decisions in "Open before freezing" are settled, the file is committed with a freeze date, and the code implements it. After that, it isn't edited. A change means `validation-v3` and a new forward period.

## Why a new version

`validation-v1` ([protocol](phase-3-validation.md)) gates each symbol on its own: at least 20 closed trades in each period, and the lower bound of a 95% Wilson interval on the target-hit rate at 0.50 or more. The first real-data run (2026-12-19, 10 watchlist symbols with enough history, `trend-v1`) showed two problems with that design. Neither is a judgment on any one symbol.

1. **No symbol can reach the trade minimum.** One position per symbol, held up to 20 bars, gives about 0.8 to 0.9 closed trades per symbol per month. The holdout (2026-01-01 on) had 9 to 13 per symbol, so every symbol fails on the minimum alone, however its trades turn out.
2. **The hit rate isn't the quantity that matters.** With a 3×ATR target and a 2×ATR stop, a rule breaks even at roughly a 40% target-hit rate before costs. Requiring a Wilson lower bound of 0.50 (about 75% hits at 20 trades) rejects rules that would make money and says nothing about how much a hit or a miss is worth.

Pooled across symbols, the same run gave:

| Period | Closed trades | Target / stop / time exits | Mean net return per trade | 95% interval (naive) |
|---|---|---|---|---|
| In-sample (before 2026) | 177 | 71 / 73 / 33 | +1.12% | −0.16% to +2.41% |
| Holdout (2026 to date) | 99 | 35 / 53 / 11 | −0.38% | −2.59% to +1.84% |

Both intervals include zero, so `trend-v1` shows no demonstrated edge on this data. The naive interval treats trades as independent, which overstates certainty (see "Statistic"). This is the motivation, not a result: v2 doesn't reuse these periods.

**Everything up to the freeze date has now been seen.** Any period before it is in-sample for v2, whatever v1 called it. So v2 is a forward test: frozen first, then measured only on signals that occur after the freeze.

## What v2 tests

- **The rule set, not a symbol.** v2 asks one question: does `trend-v1`, applied to a fixed list of symbols, have a positive average result per trade after costs? It pools every closed trade across the list.
- **Rule set under test:** `trend-v1` exactly as coded (signal, ATR stop and target, entry at the next open, gap and stop-first fills, 20-bar time exit, one position per symbol). A different rule set gets its own forward test under the same protocol.

## Frozen method: validation-v2

- **Universe.** A fixed list of symbols, recorded in this file when it's frozen. Symbols stay in the test even if they leave the watchlist, and none are added later, so the test can't drift toward symbols that did well. A symbol needs at least 252 completed daily bars at the freeze date to be on the list.
- **Forward period.** Signals whose signal bar is on or after the first trading day after the freeze date. Earlier bars are used only to warm up indicators. Completed daily bars only, as in v1.
- **Trade records are kept as they close.** When a forward trade closes, Dawn stores its record (signal, entry, exit, outcome, net return, and SPY's return over the same entry-to-exit window). Later revisions to price history don't rewrite stored trades. Replays can be compared against the stored record but don't replace it.
- **Costs.** 20 basis points per round trip, subtracted from each return, as in v1. Still an uncalibrated stress assumption. Note, 2026-12-21: stored regular-hours quotes for the watchlist and SPY show a median bid-ask gap of 1.7 basis points, 9 in 10 under 5.8, so it's on the careful side for those stocks; real fills are still unmeasured.
- **Statistic.** The mean net return per closed trade, pooled across the universe. Its interval uses standard errors clustered by entry week, because trades opened in the same week share the market's moves and aren't independent. Pending trades are excluded until they close.
- **Benchmark.** Each trade's excess return is its net return minus SPY's return over the same entry-to-exit window. A long-only trend rule can look good in a rising market just by holding stocks; this checks it adds something beyond that.

### When it's evaluated

The interval is only read at two looks, fixed in advance, so watching the running numbers can't stop the test at a lucky moment:

1. **First look:** the first time both minimums are met: at least 50 closed forward trades and at least 26 weeks since the forward period began.
2. **Final look:** 12 months after the forward period began, if the first look didn't pass.

Each look uses a two-sided 97.5% interval (95% split over the two looks). The dashboard can show running numbers before then, labeled as not a result.

### Gate

At a look, `trend-v1` passes v2 when all of these hold:

1. at least 50 closed forward trades, from at least 5 different symbols;
2. the lower bound of the 97.5% interval on mean net return per trade is above 0;
3. the mean excess return over SPY is above 0 (point estimate).

If the final look fails, the rule set has failed v2. There's no extension and no re-test of the same forward period.

### What passing allows

A symbol is eligible when the rule set has passed v2, the symbol is on the frozen universe list, and its current screen passes. There's no per-symbol gate: one symbol never has enough trades to measure. Phase 5's checklist, limits and kill switch still apply to every order. Until the rule set passes, no symbol is eligible and the research agent records "skipped", as under v1.

## Sources and limitations

- Clustering by entry week handles trades that overlap in time, but not slower shared trends across weeks. The interval is still a description of the sample, not a forecast.
- **How big an edge it can see.** Per-trade net returns in the v1 run had a standard deviation of roughly 9% to 11%. Taking 10%, the smallest mean return per trade whose 97.5% lower bound clears zero is about 2.24 × 10% ÷ √n: about 3.2% at 50 trades, 2.2% at 100, 1.6% at 200 and 1.1% at 400. To find an edge of that size 4 times in 5 (80% power), add about 40%: 4.4% at 50 trades, 2.2% at 200, 1.5% at 400. Week clustering widens these further. So 50 trades only confirms a large edge; a small real one needs hundreds of trades, which in practice means a wider universe.
- The universe is the user's own watchlist, chosen after watching these stocks, so it carries selection and survivorship bias that no forward test removes.
- Daily bars can't show the order of moves within a day. Stop-first stays conservative. Fills, spreads and liquidity aren't simulated beyond the cost assumption.
- Returns exclude dividends and taxes.

## Open before freezing

These are decided by the user and written into this file before it's frozen:

1. **Universe.** Decided 2026-12-19: `universe-v1` (`src/lib/research/universe.ts`), the 50 largest US stocks by market value, leaving out the 10 already examined, split by rank into a learn half and a test half. At about 0.85 trades per symbol per month, that's roughly 40 pooled trades a month. Whether the watchlist joins it is still open.
2. **Minimums.** 50 trades and 26 weeks as drafted, or more: confirming a +1% edge takes about 400 trades. See "How big an edge it can see": the trade minimum decides the smallest edge v2 can confirm, and the universe decides how long it takes to get there.
3. **Benchmark condition.** Keep the excess-over-SPY condition as a requirement, or report it only.
4. **Freeze date.** The forward period starts on the first trading day after it.
5. **Exits on the day of purchase.** Decided 2026-12-20 for live trading: Dawn avoids day trades, so on the day of purchase a stop sells only when the loss reaches twice the stop distance (`sameDayStopPct`), and a target waits for the next day (ARCHITECTURE.md, "Day trades"). The backtest still exits on the entry bar like `validation-v1`. Before freezing, the v2 backtest should model the live rule, so the forward test measures what Dawn would actually do.

## Order of work

First the [`trend-v1` cross-check](trend-v1-cross-check.md) on `universe-v1`'s history. It answers in days whether `trend-v1` shows an edge on symbols nobody had looked at. Then this protocol is frozen and its forward test starts, for whichever rule set the cross-check leaves standing.

The cross-check ran on 2026-12-19: no edge shown, so `trend-v1` doesn't go forward. v2 stays a draft until a new rule set, designed on the learn half and checked once on the test half, is ready for it.

## Result

None yet. Draft only; no forward period has started.
