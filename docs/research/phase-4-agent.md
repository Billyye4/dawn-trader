# Phase 4 research and operation

## Scope and versions
Recorded 2026-12-05 before any real-model performance evaluation. Prompt version: suggestions-v1; suggestions-v2 below changes only its delivery and the history format.
The model proposes at most three distinct eligible symbols or abstains. Stop/target levels come from ATR code, not the model. Confidence is logged only. There are no approval, sizing, broker write, or executor tools in this phase.

Robinhood continues feeding stored data through the existing CLI bridge. The agent itself uses only the Dawn MCP server, with strict MCP configuration, no built-in tools, no slash commands, and a deny-by-default hook. This deliberately narrows the earlier plan's direct Robinhood reads: it avoids exposing account identifiers and makes the choice set enforceable. The official MCP server SDK is pinned as a direct dependency and supports the installed client's protocol negotiation.

## Prompt suggestions-v2 (2026-12-18)
v2 changes only how the prompt is delivered and the shape of the history tool's output, to cut the cost of each run. The instructions are word-for-word those of v1 (v1 is kept in `agent/prompts/` and a test checks the two match). The tools, the gate hook, the CLI restrictions, the budget and the validation of picks are unchanged. No real-model run had happened under v1, so there are no v1 results to compare against.

- **Delivery.** v1 was written to stdin, so it reached the model as the first user message on top of Claude Code's own default system prompt. That default is several thousand tokens and is sent again on every turn, up to 12 per run. v2 passes the same text with `--system-prompt`, which replaces the default, and stdin carries only a one-line start message. A trivial local run measured about 4,200 tokens with the default system prompt and about 900 with a short `--system-prompt`.
- **History.** The history tool returns parallel arrays (`dates`, `open`, `high`, `low`, `close`, `volume`, oldest first) instead of one object per bar. Prices are rounded to cents, volume to whole shares, and dates are the bar's ET trading date (`YYYY-MM-DD`) rather than a full timestamp. Rounding to cents drops float noise below the precision prices are quoted in. The default drops from 100 bars to 60, about three months of sessions, and the agent can still ask for up to 250. A tool result stays in the conversation for every later turn, so its size is paid repeatedly.

Estimate for one history call, from 100 made-up bars with float noise like a broker feed, at JSON length / 4: the v1 default (100 rows) was about 15,500 characters, roughly 3,900 tokens. The v2 default (60 bars) is about 2,750 characters, roughly 690 tokens. For the same 60 bars the compact form alone saves about 70% (about 2,330 to 690 tokens). These figures are estimates, not billed usage.

## Research mode and prompt suggestions-v3 (2026-12-21)
The first live run (2026-12-21) was skipped: 3 stocks passed the screen, but none passed the backtest gate, and `validation-v1` passes none. Research mode, behind `DAWN_AGENT_RESEARCH_MODE` (off by default), lets a run with no gated candidates fall back to the stocks that passed the screen but failed the gate.

- **Candidates:** the same watchlist, quote and ATR checks as gated runs. Each candidate carries its `gateFailure`, and the frozen context records `candidatePolicy: "screen-only"`.
- **Priority:** gated candidates always come first. Research mode never runs while one is usable.
- **Prompt `suggestions-v3`:** used only by research-mode runs. It is v2 word for word, plus one paragraph:
  - every candidate failed the historical backtest gate, and its `gateFailure` says why;
  - that is expected, and not a reason to abstain on its own;
  - abstain if the rest of the evidence is weak;
  - these are research picks only.

  A test checks the two match apart from that paragraph. Gated runs keep v2.
- **Unchanged:** the tools, the gate hook, the CLI restrictions, the budget, pick validation, the baselines (drawn from the same research set) and scoring.
- **Reporting:** the Agent page scores gated and research-mode runs in separate tables and never pools them. An unknown stored policy counts as research mode.
- **Phase 5:** the checklist's gate rule blocks every research-mode stock.
- **How results are judged:** pre-registered in [agent-research-mode-v3.md](agent-research-mode-v3.md). It replaced [v2](agent-research-mode-v2.md) and [v1](agent-research-mode.md) on 2026-12-22, before any pick was saved.
- **Limits per run (2026-12-22):** 30 turns and 5 minutes, up from 12 and 3, for the 30-stock watchlist. Read one at a time, a candidate takes two turns (history and performance), and on the busiest 1 day in 10 at least 9 of the 30 stocks pass the screen. The $0.50 cost cap is unchanged. A run that times out has an unknown cost, which blocks later runs until it's settled.

## Cost policy
Scheduled runs are disabled by default. Set DAWN_AGENT_ENABLED=true and restart only when ready for paid runs.
Defaults: Sonnet, $10 monthly budget, $0.50 maximum reserved per run. These are engineering defaults, not measured optimal research spend. Adjust in .env; zero/negative budgets are rejected.

The monthly admission check uses the ET month and includes known ingest cost plus agent cost/reservations. One live reservation is allowed at a time. The CLI receives --max-budget-usd, and output over the cap fails validation. CLI budget controls can stop subsequent API work rather than refund a request that crosses a limit; billed usage may therefore exceed a reservation. Reported overages are retained and block further work as the monthly budget fills. This is not a guarantee of a brokerage or provider billing ceiling.

Unknown-cost failures retain the full reservation and block further agent runs until usage is verified. The worker's data-ingest jobs retain their existing schedule; this budget gates the agent, not the existing ingest bridge. Unknown Robinhood ingest cost also blocks new agent runs.

After verifying actual Claude usage:
- npm run agent -- --settle ID USD records the cost of a failed agent run.
- npm run agent -- --settle-ingest ID USD records unresolved ingest cost. A run still marked running was cut off (cancelled, or the PC or worker stopped): 45 minutes after it started, the same command also closes it as failed. Until then it's refused, because the run could still be going.
- npm run agent -- --check runs the installed CLI with the agent's exact arguments, a made-up context and a model name that can't exist. A healthy CLI accepts every argument and stops at the model with no cost. Added after the first live run (2026-12-21) failed because the CLI couldn't compile the draft 2020-12 output schema; the schema is now draft-07.
- npm run agent -- --recover clears a stranded live slot only after its owner process exited. Its cost remains unresolved.
Never settle to zero simply to bypass a budget block.

## Input and schedule policy
A current live screen, eligibility gates, current watchlist membership, and positive quotes no older than one hour are required. SPY needs a fresh quote too. Historical or empty candidate sets cost nothing. The runner freezes the candidate context and rejects a result if the active screen or candidate membership changes while Claude works.

The worker checks at/after 08:30 and 12:30 ET on trading days, before the close (16:00 ET, or 13:00 on an early-close day). Starting late runs only the current slot. One logged attempt per slot includes skipped and failed attempts; manual UI/CLI requests remain possible subject to budget and busy checks. Market holidays have no scheduled slot (`src/lib/market-calendar.ts`, 2026-12-21); a manual run on a closed day still needs prices under an hour old.

SPY is fetched as a benchmark alongside watched symbols without putting it on the visible watchlist. Newly uncovered symbols trigger the three-year backfill.

## Scoring policy
Each agent pick receives a strongest-trend and a seeded-random comparison from the exact same surviving set, with a shared pair index. Strongest trend ranks the set by (price − SMA50) ÷ ATR14, with exact ties broken by symbol, and pairs the agent's nth pick with the nth strongest stock (`src/lib/agent/baselines.ts`). It replaced a top-score comparison on 2026-12-22, before any pick was saved: every stock that passes the screen scores 100, so that was always a tie. The random pick can repeat a symbol, which is intentional; baselines never enter the inbox or any order path.

Entry references are the observed quotes at request time, frozen with the suggestion. Horizons are the 1st, 5th and 20th benchmark trading-session dates STRICTLY AFTER the suggestion's ET date. The symbol must have a bar on that exact benchmark date. Missing data stays pending instead of shifting to a later date. Current ET-date bars are excluded until the next calendar day. Repeated scoring is idempotent and retains the first observed score even if the broker revises history.

Scores are close/observed-price returns compared with the same-window SPY return; they are not fills, total returns, or after-cost strategy returns. Scoring excludes dividends, tax, spread, and slippage. Serial dependence, survivorship, entry-time quote differences, and unequal missing-data coverage limit interpretation. The comparison table shows counts so sparse coverage is visible. No live-trading limits should be raised from demo fixtures or a few favorable observations.

## Demo and verification
Demo fixtures use fictional companies and BMARKX, a generated benchmark. They are explicitly marked demo-fixture-v1, do not invoke Claude, and do not override eligibility. Some horizons are complete and others pending. A real-model run against Robinhood-fed data remains a separate integration check; synthetic tests do not establish profitable predictions.

Sources: the [official MCP SDK server guide](https://ts.sdk.modelcontextprotocol.io/v2/servers/tools) and [stdio guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio). CLI flags were verified against the installed claude --help, without starting a paid run.
