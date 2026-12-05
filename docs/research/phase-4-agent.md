# Phase 4 research and operation

## Scope and versions
Recorded 2026-12-05 before any real-model performance evaluation. Prompt version: suggestions-v1.
The model proposes at most three distinct eligible symbols or abstains. Stop/target levels come from ATR code, not the model. Confidence is logged only. There are no approval, sizing, broker write, or executor tools in this phase.

Robinhood continues feeding stored data through the existing CLI bridge. The agent itself uses only the Dawn MCP server, with strict MCP configuration, no built-in tools, no slash commands, and a deny-by-default hook. This deliberately narrows the earlier plan's direct Robinhood reads: it avoids exposing account identifiers and makes the choice set enforceable. The official MCP server SDK is pinned as a direct dependency and supports the installed client's protocol negotiation.

## Cost policy
Scheduled runs are disabled by default. Set DAWN_AGENT_ENABLED=true and restart only when ready for paid runs.
Defaults: Sonnet, $10 monthly budget, $0.50 maximum reserved per run. These are engineering defaults, not measured optimal research spend. Adjust in .env; zero/negative budgets are rejected.

The monthly admission check uses the ET month and includes known ingest cost plus agent cost/reservations. One live reservation is allowed at a time. The CLI receives --max-budget-usd, and output over the cap fails validation. CLI budget controls can stop subsequent API work rather than refund a request that crosses a limit; billed usage may therefore exceed a reservation. Reported overages are retained and block further work as the monthly budget fills. This is not a guarantee of a brokerage or provider billing ceiling.

Unknown-cost failures retain the full reservation and block further agent runs until usage is verified. The worker's data-ingest jobs retain their existing schedule; this budget gates the agent, not the existing ingest bridge. Unknown Robinhood ingest cost also blocks new agent runs.

After verifying actual Claude usage:
- npm run agent -- --settle ID USD records the cost of a failed agent run.
- npm run agent -- --settle-ingest ID USD records unresolved finished ingest cost.
- npm run agent -- --recover clears a stranded live slot only after its owner process exited. Its cost remains unresolved.
Never settle to zero simply to bypass a budget block.

## Input and schedule policy
A current live screen, eligibility gates, current watchlist membership, and positive quotes no older than one hour are required. SPY needs a fresh quote too. Historical or empty candidate sets cost nothing. The runner freezes the candidate context and rejects a result if the active screen or candidate membership changes while Claude works.

The worker checks at/after 08:30 and 12:30 ET on weekdays, before 16:00 ET. Starting late runs only the current slot. One logged attempt per slot includes skipped and failed attempts; manual UI/CLI requests remain possible subject to budget and busy checks. Holidays use available bars and freshness; exchange calendars are not yet modeled.

SPY is fetched as a benchmark alongside watched symbols without putting it on the visible watchlist. Newly uncovered symbols trigger the three-year backfill.

## Scoring policy
Each agent pick receives a top-score and a seeded-random comparison from the exact same surviving set, with a shared pair index. Score ties are broken by symbol. Repeated comparison symbols are intentional; baselines never enter the inbox or any order path.

Entry references are the observed quotes at request time, frozen with the suggestion. Horizons are the 1st, 5th and 20th benchmark trading-session dates STRICTLY AFTER the suggestion's ET date. The symbol must have a bar on that exact benchmark date. Missing data stays pending instead of shifting to a later date. Current ET-date bars are excluded until the next calendar day. Repeated scoring is idempotent and retains the first observed score even if the broker revises history.

Scores are close/observed-price returns compared with the same-window SPY return; they are not fills, total returns, or after-cost strategy returns. Scoring excludes dividends, tax, spread, and slippage. Serial dependence, survivorship, entry-time quote differences, and unequal missing-data coverage limit interpretation. The comparison table shows counts so sparse coverage is visible. No live-trading limits should be raised from demo fixtures or a few favorable observations.

## Demo and verification
Demo fixtures use fictional companies and BMARKX, a generated benchmark. They are explicitly marked demo-fixture-v1, do not invoke Claude, and do not override eligibility. Some horizons are complete and others pending. A real-model run against Robinhood-fed data remains a separate integration check; synthetic tests do not establish profitable predictions.

Sources: the [official MCP SDK server guide](https://ts.sdk.modelcontextprotocol.io/v2/servers/tools) and [stdio guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio). CLI flags were verified against the installed claude --help, without starting a paid run.
