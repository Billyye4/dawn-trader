# Phase 3 validation protocol

Recorded 2026-12-05, before the first Dawn screen/backtest run.

## Question and decision
Can a fixed, simple long-only rule set clear a conservative historical gate after estimated costs? This implements an experiment, not a claim of profitability. Rule version `trend-v1` is experimental and is not adopted for live trading.

## Frozen method: validation-v1
- Completed daily bars only: dates strictly before the run's ET calendar date. Replay uses the same boundary. Today's partly formed bar is excluded even after the close.
- Signal: close above SMA(50), Wilder RSI(14) in [40,70], and volume at least the previous 20 bars' average volume. Each rule is worth 1/3 of 100; all three must pass. At least 50 bars required.
- Risk distance: stop = entry minus 2 x signal ATR(14); target = entry plus 3 x signal ATR(14). For screening, entry is the signal close; simulation rebases these distances at the next available bar's open. ATR uses Wilder smoothing.
- Each signal enters on the next bar's open. One simulated position per symbol; ignore signals while it is open. On the entry bar and subsequent bars check open gaps first (stop gaps fill at open; target gaps fill at target), then intraday stop before target. Maximum holding time is 20 bars including entry; time exits fill at close.
- Round-trip cost: 20 basis points subtracted from each return. This is an uncalibrated stress assumption, not a measured Robinhood spread/slippage estimate. Test other estimates in a new protocol version.
- Frozen cutoff: 2026-01-01 UTC. Signals and their entire outcomes before cutoff are in-sample. Holdout signals start at cutoff, using earlier bars only for indicator warmup. A training trade that has not closed before cutoff stays pending, never borrows holdout outcomes. Trades still open at the observation boundary remain pending and are excluded from denominators.
- Gate for EACH period: at least 20 closed trades, lower bound of the two-sided 95% Wilson interval >= 0.50, and mean net return > 0. Final eligibility requires the current screen and BOTH period gates. A hit means target reached before stop/time exit; profitable time exits are not target hits.
- Predeclared version-level criterion: every symbol exposed as a survivor must pass both period gates. Failure leaves it blocked. Sparse data is a failure, not permission to lower thresholds.
- No automatic rule adoption. This split is retrospective: the history already existed when this protocol was written. Repeated holdout evaluation after new bars or revised data is monitoring, not a fresh untouched experiment. Any tuning requires a new version and a new, genuinely unseen validation period.

## Sources and limitations
The [NIST confidence interval reference](https://www.itl.nist.gov/div898/handbook/prc/section2/prc241.htm) describes the Wilson interval used here. Wilson assumes binomial observations; non-overlapping trades reduce mechanical overlap but do not establish independence. Its range is descriptive, not a calibrated forecast.

Daily OHLC cannot identify intraday ordering; stop-first is conservative. Current watchlists have survivorship bias; splits, dividends, delistings, missing bars and broker revisions can distort results. Returns exclude dividends and taxes. No portfolio constraints, order liquidity or fill guarantees are simulated. Replay is deterministic over currently stored bars; it is not an as-known-at-the-time reconstruction because ingestion can revise history.

## Result
Implementation verification: 132 automated tests pass, including hand-computed indicator/fill fixtures, cutoff isolation, costs, replay, and persistence. The initial live run has an empty watchlist, so no real-data research result exists. Do not fabricate research results from demo prices; the demo demonstrates calculation and presentation only. The rule remains unadopted.
