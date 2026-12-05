# Build phase 3 screen and backtest

The Screener now shows a persisted result for each watched symbol, the rule that failed, and the in-sample and holdout backtests. Shared versioned indicator/rule logic drives both the current screen and deterministic historical replay. Backtests account for next-open entry, adverse gaps, ambiguous daily bars, costs, and incomplete observations.

Tracking issue: add the issue number created from phase-3-issue.md before publishing.

The additive migration creates ScreenRun, ScreenResult, and BacktestResult. Apply it with `node node_modules/prisma/build/index.js migrate deploy` after backing up. Run `npm run screen` on stored bars or `npm run screen -- --as-of YYYY-MM-DD` for replay. The worker and demo seed also compute screens.

The validation note preregisters trend-v1 and validation-v1. Costs are uncalibrated, the holdout is retrospective, and no version has been adopted for trading. A semantic HTML table is used for the first Screener; a table library is deferred until sorting/filtering requires it.

Validation completed locally: 132 tests passed, TypeScript, ESLint, changelog consistency, production build, and diff formatting checks passed. The new migration applied to an isolated validation database, live database (after backup), and demo database. CLI screen/replay and production HTTP checks passed on fictional demo data, including default-live selection after a replay and a missing-run empty state. GitHub issue/PR publication is pending CLI sign-in.
