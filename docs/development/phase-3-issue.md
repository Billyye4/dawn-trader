# Phase 3: deterministic screen, backtest gate, and replay

## Problem
The Screener is a placeholder. Dawn needs deterministic evidence before phase 4 exposes candidates to the agent.

## Acceptance criteria
- [x] Every watched symbol has a score or a named history/rule failure.
- [x] Versioned SMA, Wilder RSI, ATR, volume rules, and ATR stop/target levels share logic with backtests.
- [x] Entries use next-bar opens, gap-aware exits, stop-first ambiguous bars, holding limits, and net costs.
- [x] Training outcomes cannot cross the frozen holdout cutoff; pending trades are excluded.
- [x] Both historical period gates require minimum samples, Wilson lower bound, and positive net returns.
- [x] Runs persist configuration, source fingerprint, rules, and individual trade outcomes.
- [x] Screener shows run history, funnel, both period results, and rule details.
- [x] Manual runs, deterministic replay, worker refresh, and demo data are supported.
- [x] Validation assumptions and limitations are recorded before first research runs.
- [x] Tests, typecheck, lint, changelog check, and production build pass.

## Validation
Use synthetic hand-computed fixtures and isolated migrated databases. Demo prices demonstrate screens only. No model or broker calls are needed. Rule version trend-v1 remains experimental and unadopted.
