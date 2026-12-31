# Dawn Architecture

Status: draft for the from-scratch rebuild. Last updated 2026-12-04.

Dawn is a personal stock dashboard with an LLM agent that can spend real money in a small, separately funded Robinhood account. The central design question is where decision authority sits, and the answer is: **in code, not in the model.** Entries and exits are decided by a deterministic checklist. The agent screens nothing, sizes nothing, and can only propose; an order goes out only after the checklist approves it, and an entry also needs your approval unless you have turned on auto-trading.

The agent engine is the Claude CLI running headless. The Robinhood MCP server, Robinhood's official agentic interface, is the only path to the brokerage.

## Goals

- Show watchlist, price charts, and portfolio in one local dashboard.
- Gate every entry on evidence, not model confidence: a quant score computed before any model sees the data, and a backtest of the same rules.
- Let the agent propose entries with written reasoning, and log every proposal.
- Decide every order with a deterministic checklist that returns either an approved order or the first rule that failed.
- Make any run auditable after the fact: every screened symbol, the rule that passed it over, every proposal, every check.
- Find out honestly whether the system works: does it beat holding SPY, and does the agent beat simply taking the top-scoring stock?
- Track profit net of fees and AI cost, with tax estimates to plan around.
- Be rebuildable: everything lives in a public Git repo, secrets never do.
- Be easy to show: anyone who clones the repo can see every screen in demo mode, without a brokerage account.

## Non-goals

- Paper trading. Suggestion scoring judges the agent against real prices instead. Showing those scores in dollars (see "Earnings scoring and self-improvement") is a view of the same scores, not simulated orders.
- Letting the model decide sizing, stops, targets, or whether an order is allowed.
- Multi-user, cloud hosting, or high-frequency anything. This runs on one machine.
- Code signing and distributing installers. The app is built from source and run locally; see Security for what replaces the guarantees signing would give.

## Changes from the original build

| Original | Rebuild | Why |
|---|---|---|
| Checklist approval was enough to execute | Entries need your approval by default; auto-trading is an option you turn on. Exits stay automatic | Extra check while trust is built, removable once there is evidence; a stop that waits for a human is not a stop |
| Paper-trading mode | Removed | Suggestion scoring covers judging the agent |
| Electron from the start | Local web app first, Electron in the polish phase | Something visible sooner, less packaging early |
| Backtest gate on the raw hit rate | Gate on the low end of the hit rate's confidence range, after costs, with a holdout period | 12 hits in 20 is consistent with a coin flip; small edges vanish once costs count |
| Agent picks judged on their own | Every agent pick is scored next to the strongest-trend pick and a random pick | Shows whether the agent adds anything beyond the screen |

## Stack

Decided 2026-12-04, matching the original build.

| Area | Choice |
|---|---|
| Language | TypeScript throughout |
| App | Next.js (App Router): React UI, Server Actions for changes |
| Database | SQLite via Prisma, WAL mode |
| Background jobs | Separate Node worker process (`worker/`) sharing the Prisma client |
| UI components | shadcn/ui on Radix primitives (component source copied into `src/components/ui`), colored by the Dawn theme tokens |
| Tables | Semantic HTML table for the phase 3 Screener; TanStack Table deferred until interactive sorting/filtering needs it |
| Charts | TradingView Lightweight Charts, credited with a link under every chart and a notice in the README, as its license asks; Recharts only if the stats page needs chart types it lacks |
| Validation | zod (agent output, API inputs) |
| Tests | Vitest |
| Agent engine | Claude CLI, headless |
| MCP | `@modelcontextprotocol/sdk` for the local tool server. Robinhood is reached through the Claude CLI (see "Broker access") |
| Desktop shell | Electron, phase 6 |

Still to confirm:

| Area | Working assumption | Changes if |
|---|---|---|
| Price history | Robinhood MCP, behind a provider interface | It lacks enough daily history for the backtest gate |

## System overview

```mermaid
flowchart LR
    UI[Dashboard<br/>Next.js / React] <-->|route handlers| API[API]
    API <--> DB[(SQLite<br/>Prisma)]
    WORKER[Worker process] <--> DB
    WORKER --> INGEST[Data ingest]
    WORKER --> SCREEN[Quant screen<br/>+ backtest gate]
    WORKER --> RUNNER[Agent runner]
    WORKER --> EXITS[Exit monitor]
    INGEST --> BRIDGE[CLI bridge<br/>gate + recorder hooks]
    BRIDGE -->|exact read calls| CLI
    RUNNER -->|spawns| CLI[Claude CLI<br/>headless]
    CLI -->|Robinhood sign-in| RH[Robinhood MCP]
    CLI -->|read-only queries| LOCAL[Dawn MCP<br/>tool server]
    LOCAL --> DB
    API --> CHECK[Checklist]
    EXITS --> CHECK
    CHECK -->|approved order only| EXEC[Order executor]
    EXEC -->|one exact order call| BRIDGE
```

The model sits on one side of the diagram and order placement on the other, with only the checklist between them. The agent process never holds an order tool.

## Broker access

Decided 2026-12-04: everything that touches Robinhood goes through the local Claude CLI, which holds the Robinhood sign-in. Dawn never sees a Robinhood token. Set it up once with `claude mcp add robinhood-trading --transport http https://agent.robinhood.com/mcp/trading`, then sign in through `/mcp` in `claude`.

Ingest and the executor don't let a model decide anything. They use the **CLI bridge** (`src/lib/broker/cli-bridge.ts`), in which the model is only a relay:

1. Dawn writes a plan: the exact tool calls it wants, names and arguments.
2. It starts `claude -p` on Haiku with:
   - `--permission-mode dontAsk` and the planned tools in `--allowedTools`;
   - `--tools ""`, so no built-in tool (shell, files, web) exists in the run at all;
   - `--no-session-persistence`, so no transcript with account data is written to disk;
   - `MAX_MCP_OUTPUT_TOKENS=100`, so almost every result goes to a file instead of the model's context, which keeps runs cheap;
   - a settings file holding two hooks:
     - `agent/hooks/gate.mjs`, a `PreToolUse` hook on every tool, allows a call only if it matches an unused planned call exactly, and denies everything else, including every non-Robinhood tool. It fails closed: any error blocks the call. Parallel calls claim plan slots with exclusive file creation, so no planned call can run twice.
     - `agent/hooks/record.mjs`, a `PostToolUse` hook on Robinhood tools, saves each raw `tool_response` to its own file. When the CLI has saved a large result to a file (it deletes these when the run ends), the recorder reads that file straight away, but only if it is the CLI's own file for that tool inside the Claude config folder.
3. Dawn reads those files, validates them with zod, and ignores the model's reply. A result is accepted only if the gate claimed its call. A result the gate never saw means the hooks didn't load, and the whole run is discarded.
4. If the model skipped a planned call, the missing calls get one more run on their own; anything still missing is an error. A call marked `optional` is the exception: it goes last, is asked for once, and can't fail the run. If it hangs until the time limit, the run still counts when every required answer was already saved. Only the 15-minute candles use this.

The bridge only accepts tools from the lists in `src/lib/broker/tools.ts`: read tools for ingest and the agent, and order tools for the phase 5 executor. `bridgeRead` refuses every order tool.

**An order call** (`bridgeOrder`, built 2026-12-25; so far only the preview command below uses it) is one planned call in a run of its own, with 45 seconds to finish. Unlike a read, it's never repeated by itself. It ends in one of these ways:
- **An answer,** or the text of a failed call, which an extra hook (`PostToolUseFailure`) saves.
- **Proven never made.** Claude sometimes skips a call. That's only believed with three signs at once: the run ended normally; its whole log is there and shows no tool call; and the gate was never asked. Claude's log shows even blocked calls (checked 2026-12-25 on a made-up tool server).
- **Unknown,** for everything else: the call may have gone through.

**Cost.** Each bridge run costs about $0.0025 to $0.003 of Claude usage whatever its size (measured 2026-12-04), stored per ingest run in `IngestRun.costUsd`. At the default schedule that is roughly $9 a month for market data. If the CLI is signed in with a Claude subscription, this usage counts against the plan's limits rather than being billed.

**Usage** (`src/lib/claude-usage/`). Both kinds of Claude run, the bridge and the agent, use `--output-format stream-json --verbose`, whose lines include the plan's limits as well as the result. `CliOutputReader` reads the lines as they arrive and keeps only the result line and the usage numbers, because the other lines hold the conversation. Token counts go on `IngestRun` and `AgentRun`, failed runs included; a run shared by two jobs is split between them; and a run that reports none is stored as unknown, not zero. The newest reading of each limit goes in `PlanLimit`, for the bars in the header (`src/components/shell/PlanUsage.tsx`). The limits (`rate_limit_event`, `unifiedWindows`) were found by testing on 2026-12-23 and aren't documented, so a missing or odd value means "not reported" and never fails a run. All of this is display only: the agent's budget still uses dollars (`src/lib/agent/budget.ts`).

**Robinhood's responses** (`src/lib/broker/robinhood.ts`) are JSON text shaped `{ data, guide }`, with numbers as strings. `guide` is advice for the model and is ignored. Dawn selects the one account with `agentic_allowed`, never by nickname, and uses its number only as a tool argument. Positions carry no price, so the portfolio job values them at fresh quotes. Gap-fill bars (`interpolated`) are skipped. A changed shape fails the job instead of writing wrong numbers.

The agent runner is different: there the model does choose its calls, but only among read-only tools (see component 4).

The probe (`npm run probe:robinhood`) checks the setup, lists the server's tools against Dawn's lists, and makes a few read-only calls to learn each tool's arguments and response shape. It prints structure and date ranges only. With `-- --save` it also saves the raw responses, which contain account data, to the git-ignored `data/probe/`; by default it saves nothing.

`npm run probe:robinhood -- --candles` (`scripts/candles-check.ts`) tests something else: whether the price requests ingest sends (`src/lib/broker/requests.ts`) return the prices Dawn has stored. They follow the style Robinhood's tools have described since 2026-12-23, a list of symbols and a start time, and ingest switched to it after the check passed that day. It opens the database read-only, prints counts and dates but no prices, and saves nothing. Run it again if Robinhood changes its tools.

## Pipeline

Each run moves symbols through stages that only narrow the set. Every symbol that drops out records the stage and rule that dropped it.

1. **Ingest:** quotes, daily bars, positions, balances.
2. **Quant screen:** indicators and a score per symbol, computed before any model sees the data.
3. **Backtest gate:** the same rules replayed over history, after costs; the low end of the symbol's hit-rate confidence range must clear a minimum.
4. **Agent:** reads the survivors, proposes zero or more entries with a thesis.
5. **Checklist:** decides each proposal; returns an order or the first failed rule.
6. **Approval:** you approve or reject each approved entry. With auto-trading on, an entry within the auto-trading limits skips this step.
7. **Execution:** the executor submits exactly the checked order, then the exit monitor watches it.

## Components

### 1. Data ingest

Pulls quotes, daily bars, positions, and account balances on a schedule and writes them to SQLite. No LLM involved.

- Reaches the Robinhood MCP through the CLI bridge, with exact read calls only.
- Sits behind a `MarketDataProvider` interface (`src/lib/ingest/types.ts`) so a plain market data API can back it up for price history. A seeded fake provider serves tests and demo mode.
- Validates every row before writing (prices positive, high and low consistent, no future timestamps, only requested symbols). A bad row is skipped and counted, never repaired.
- Idempotent upserts keyed on `(symbol, interval, ts)` so reruns never duplicate bars, and a revised bar overwrites the old one.
- Every job run is recorded in `IngestRun` with its status, counts, and Claude cost, for the health panel and the budget.
- The worker schedule (`src/lib/worker/schedule.ts`), from Sunday 8 PM ET to Friday 8 PM ET: quotes and the portfolio every 15 minutes in regular hours and every 60 outside them, fetched together in one Claude CLI run (the provider's `combineNextQuotesWithPortfolio`), with held symbols quoted alongside the watchlist. Quotes only feed the dashboard and the agent's research: right before each scheduled agent run the worker fetches fresh ones and times the run from when that fetch finished (a run ignores quotes stamped after its own time), and phase 5 orders fetch their own (entry rules 6 and 7), so this cadence never decides a price; daily bars after 4:30 PM ET each weekday and again at 8 AM ET the next morning, which also cover the stocks your own picks are scored on (component 9); the earnings calendar at 7:30 AM ET each weekday, before the agent's first run, for the watchlist and held symbols (one `get_earnings_calendar` call covering a week back to 23 days ahead). Bars are fetched with one request per CLI run, one after another, each covering as many symbols as fit in one answer (`barsBatch`): 75 for the usual two weeks, 16 for three years, 10 for five. An answer Robinhood cut short fails the fetch, and a symbol missing from an answer is recorded as rejected. The first bar fetch backfills three years; later ones start two weeks before the oldest of the symbols' newest bars, so a long stop leaves no gap. A watchlist symbol with no bars, or whose bars end before SPY's, is fetched on its own at the next tick, so it doesn't wait for the next scheduled run. It's asked for once per worker process unless the fetch fails, and again only after it has caught up or left the watchlist. A failed job retries after 5 minutes, then 10, 20 and 40, capped at an hour, and the wait resets after a success. When the CLI makes no Robinhood call at all (the server isn't connected), the tick stops its other Robinhood jobs instead of failing each in its own run. These hours are placeholders until session times come from the broker. Holidays and 1 PM closes come from a list of the NYSE's official dates through 2028 (`src/lib/market-calendar.ts`): on a closed day, and after an early close, quotes and the portfolio drop to every 60 minutes but keep running, so an order Dawn didn't place still shows. The agent has no scheduled slot on a closed day. The worker is meant to run in the background all day: it lowers its own priority to below normal (the Claude CLI runs it starts inherit that), starts with `node --import tsx` rather than the tsx launcher, and turns off Prisma's query plan cache, which otherwise kept every backfill upsert in memory. After a three-year backfill it holds about 130 MB, down from about 380 MB with npm and the tsx launcher.
- **Is the worker alive?** Every minute it rewrites a heartbeat file next to the database (`dawn.db.heartbeat`: a process id and times, nothing else), on its own timer so a long job still counts as alive, with the start time of the job in progress (`src/lib/worker/heartbeat.ts`). Today's health panel starts with a Worker line, and every page shows a red notice under the header when the heartbeat is over 3 minutes old without a clean stop (a crash, or the PC slept or restarted) or one job has run over 30 minutes; a worker you stopped gets a plain one (`src/components/shell/WorkerNotice.tsx`). Only a stop someone asked for is written as a stop, so an error that ends the worker shows as a fault. A demo database has its own heartbeat file, so it never shows the real worker. Found necessary on 2026-12-19, when the worker had stopped over a weekend and nothing on Today said so: weekend prices are allowed to be days old.
- **With no page open:** a warning on a page isn't enough, because the worker is also what sends Dawn's alerts, so it can't say that it's off. A second scheduled task, "Dawn worker check", runs `scripts/worker-check.ps1` every 10 minutes while you're signed in. It's plain PowerShell and needs none of Dawn's code or packages, since a broken install would stop both.
  - It reads the same heartbeat with the same limits (a test keeps them equal), and looks again 2 minutes later, so a PC that just woke up isn't a false alarm.
  - A worker that ended without being stopped is started with `worker:task -- -Start`, at most 3 times a day, with an alert either way. While `worker-service.ps1` is still restarting a crashed worker, the check leaves it alone, and alerts once if it's off for 30 minutes.
  - A stuck worker only gets an alert: closing it by force could cut off a job. One you stopped is never started, and you're reminded once after 4 hours. `-Stop` on a worker that had already ended leaves `data/worker.stop` in place, which counts as stopped too.
  - It does nothing while `data/update.lock` belongs to a running update. The worker's own lock still prevents two workers.
  - It keeps what it already told you in `dawn.db.check` next to the database and logs to `logs/worker-check.log`, both without account data. It can't use `worker.log`, which Windows keeps locked while the worker runs.
  - Limits: alerts show only on this PC, it can't run while the PC is off, asleep or signed out, and it doesn't watch the dashboard.
- **Keeping it running:** `npm run worker:task -- -Install` registers a Windows scheduled task for your account only (no admin, no stored password) that starts the worker, with no window, a minute after sign-in. It goes through `conhost.exe --headless`, because PowerShell's `-WindowStyle Hidden` still leaves a window when Windows Terminal is the default, and closing that window ended the worker silently (2026-12-24). If only `conhost.exe` ends, as when the task is stopped in Task Scheduler, the worker lives on without a console, and Windows can't start a program that would share it (exit code 3221225794; price fetches failed this way on 2026-12-27). So every program the worker starts uses `windowsHide`, which gives it a hidden console of its own, and none shares the worker's output, because Windows then ignores that option. `tests/no-window.test.ts` closes the window for real. `scripts/worker-service.ps1` starts it again after a crash, 1 to 15 minutes apart, and gives up after 10 crashes in a row; a clean exit (stopped on request, or a second copy finding one already running) ends it. Output goes to `logs/worker.log` next to the database. `-Stop` asks the worker to stop through a `data/worker.stop` file, so the stop is clean and recorded. `-Start` and `-Install` succeed only when the worker has written its heartbeat and stayed up for 10 seconds, because starting a task only asks Windows to do it: on 2026-12-24 a start never took effect, and the worker was off for about 17 hours. `-Start` also brings a task from an older version up to date first, unless the worker is running, and sets up the check above. `-Install` sets up both tasks and `-Remove` deletes both.
- **Updating:** `npm run update` (`scripts/update.mjs`) runs the whole update in a fixed order, so no step is forgotten. Until the new code arrives, any failure starts the old version again. The build comes before the database update, so a failed build leaves the data as it was. After that, a failure stops the update and says what state Dawn is in; it never restores a backup by itself, because that overwrites data. It stops the dashboard only if the process on port 3000 is `next start` from this folder (`scripts/dashboard.ps1`), and settings come only from `.env`, not from the window it runs in. The last finished update is kept in `data/updated-to`, so an interrupted one, or a `git pull` by hand, is finished on the next run. It uses only Node's own modules, since the packages are replaced on the way. The exe (phase 6) will need its own updater.
- Robinhood's daily history reaches back five years (1,254 SPY bars on 2026-12-04). A day's bar isn't published by the evening: at 6:40 PM and again at 7 PM ET on 2026-12-04, the newest bar was still the day before. The 8 AM refresh picks it up before the pre-open screen runs.

### 2. Quant screen

Pure functions over bars. No I/O, no model.

Implemented in phase 3 with experimental `trend-v1` and `validation-v1`; see [the frozen validation protocol](docs/research/phase-3-validation.md). Current bars are excluded until the next ET calendar day. The screen also blocks bars over seven calendar days old. The version is not adopted for trading. Both historical periods must clear their gates for a current candidate to qualify. The holdout is retrospective, not a claim of unseen-data validation.

- **Indicators** (`src/lib/indicators/`): SMA, RSI, ATR, average volume, and whatever else the rule set needs. Each takes bars up to a point in time and nothing after it.
- **Rule set:** a list of named rules, for example "close above 50-day SMA", "RSI between 40 and 70", "volume above 20-day average". Each passes or fails; the score is the weighted sum. The rule set has a version string stored with every result, so live screening and backtests can be matched.
- **Stops and targets:** computed here from ATR (for example, stop at entry minus 2×ATR, target at entry plus 3×ATR). The backtest uses the same formula, so its hit rate measures what would actually be traded. The agent cannot change them.
- **Output:** one `ScreenResult` per symbol per run, with score, indicator values, and either "passed" or the first rule that failed.

### 3. Backtest gate

Replays the rule set over each symbol's history to ask: when these rules fired before, how often did price reach the target before the stop?

- **No look-ahead, by construction:** the signal at day *t* is computed from `bars.slice(0, t + 1)` only. The outcome is then read from later bars. A test truncates the future and asserts the signals don't change.
- **Realistic fills:** a signal on day *t*'s close enters at day *t + 1*'s open. If one day's bar touches both the stop and the target, it counts as a stop, since daily bars can't show which came first.
- **Costs:** every simulated trade's return is net of an estimated round-trip cost (spread plus slippage, in basis points, a setting). Small edges often disappear once costs count.
- **Gate:** a symbol passes only if all of these hold:
  - at least 20 historical signals;
  - the low end of the 95% confidence range for its hit rate (the Wilson lower bound) is at or above the minimum (a setting). With few samples the range is wide, so the bar is effectively higher: 12 hits in 20 is a 60% hit rate, but its range is about 39% to 78%, which includes a coin flip;
  - the average return per signal, after costs, is above zero.
- **Rule-set validation with a holdout:** a new rule-set version is tuned only on history before a cutoff date. It is then run once over the stretch after the cutoff, which it was never tuned on (walk-forward testing). Both numbers are stored and shown side by side, and a large gap between them means the rules are overfit. Before running the holdout, the pass criterion is written down in the version's research note (see Research); if it fails, the version is not adopted.
- **Held-back stocks:** the 75 test stocks (`TEST_V2`) can't be added to the watchlist (`src/lib/watchlist.ts`), so their prices and results stay unseen until a rule is ready to be checked on them.
- **Survivorship bias:** today's watchlist is made of stocks that did well enough to get noticed, which flatters any backtest over them. The holdout and suggestion scoring are the corrections; the screener notes this next to backtest numbers.
- **Honest labeling:** the in-sample result is optimistic and not predictive. The dashboard says so next to every backtest number. Suggestion scoring (below) is the out-of-sample check on real days.
- Results are stored per immutable screen snapshot, with a unique hash of rule/config versions, ET observation date, watchlist and OHLCV inputs. Worker runs daily and after successful bar refreshes or watchlist changes; identical inputs reuse results. Replay is explicitly labeled and never replaces the default live run. `ScreenState` tracks which live snapshot is active, including when a prior cached snapshot is restored; the worker and Screener use this selection rather than the highest snapshot id. Training positions still open at the cutoff remain pending. Positions are non-overlapping per symbol, and expire after 20 observed bars. Full per-trade outcomes are retained.

### 4. Agent runner

Spawns the Claude CLI in headless mode at the weekday 08:30/12:30 ET slots, or on demand from UI/CLI when explicitly enabled. Phase 4 was released in 0.5.0; [the operating and scoring policy](docs/research/phase-4-agent.md) defines the defaults and limitations. The agent now uses ONLY the read-only Dawn MCP server under strict configuration. Robinhood still feeds stored data through ingest; direct broker tools are deliberately absent from the agent to avoid identifier exposure and enforce candidate scope.

```
claude -p "<run prompt>" \
  --output-format stream-json --verbose \
  --mcp-config "<temporary per-run MCP config>" --strict-mcp-config \
  --settings <run settings with the bridge gate> \
  --allowedTools "mcp__dawn__candidates,mcp__dawn__history,mcp__dawn__performance,mcp__dawn__portfolio" \
  --permission-mode dontAsk \
  --max-turns 12 --max-budget-usd 0.50 --tools "" --no-session-persistence
```

- **Only sees survivors.** The prompt and the Dawn tool server expose the symbols that passed the screen and the backtest gate, with their scores, stops, and targets.
- **Read-only by construction.** Only the per-run Dawn server is loaded. The allowlist and dedicated agent hook name its four read tools; SQLite opens read-only and symbol queries are restricted to the frozen survivors. No Robinhood or built-in shell/file/web tools are exposed to this agent.
- **Narrow output.** The final JSON block must match the zod schema in `src/lib/agent/schema.ts`: symbol (must be a survivor), thesis, risks, and a confidence value. Confidence is logged for later analysis and never used to gate anything. Quantity, limit price, stop, and target come from code, not from this output.
- **Invalid output** is logged as a failed run and nothing from it is applied.
- **Baseline picks.** For each agent pick, the runner also records two comparison picks from the same survivors: the top-scoring symbol, and one chosen at random (seeded and logged, so it can be reproduced). They go through suggestion scoring only, never to the checklist or inbox. If the agent doesn't beat them, that's a real finding: the AI budget is better spent elsewhere.
- **Skips empty runs.** If nothing passes the screen and the gate, the CLI is not started, so a quiet day costs nothing.
- **Research mode (built 2026-12-21, off by default).** `validation-v1` can't pass any stock, so the agent's runs were all skipped and no track record could build. With `DAWN_AGENT_RESEARCH_MODE=true`, a run with no gated candidates falls back to the stocks that passed the screen but failed the gate, with the same watchlist, quote and ATR checks. The run is stored with `candidatePolicy` "screen-only" and uses prompt `suggestions-v3` (v2 word for word, plus one paragraph saying every candidate failed the gate and why each one did). Gated runs always come first and keep `suggestions-v2`. The baselines are drawn from the same research set. The Agent page scores the two policies in separate tables and never pools them, and the inbox labels each research-mode pick with its gate failure. Phase 5 is unchanged: the checklist's "Screen and backtest gate" rule blocks every one of these stocks. How the results will be read is pre-registered in [docs/research/agent-research-mode-v3.md](docs/research/agent-research-mode-v3.md): 30 named stocks, and 40 scored picks from at least 20 different days. A run may take 30 turns and 5 minutes, under the same $0.50 cap.
- **Full audit trail.** The CLI's raw result line, including session id and cost, is stored with each run, and nothing else it printed.

### 5. Dawn MCP tool server

A small local MCP server (`mcp-server/`) giving the agent read-only queries over SQLite: price history, screen results, backtest results, past suggestions and how they scored, current positions and limits. It opens the database read-only, so it has no way to write.

### 6. Checklist

The only component that can approve an order. Pure function: it takes the proposal plus fresh state (quote, account equity, positions, limits, today's activity) and returns either `{ ok: true, order }` or `{ ok: false, rule, detail }` for the first rule that failed. It runs when a proposal arrives (so the inbox shows the result) and again immediately before submission, with freshly fetched state.

**Built 2026-12-19, in use for buys and exits since 2026-12-22:** `src/lib/checklist/` has `checkEntry` and `checkExit`. Before rule 1 they check that every amount is whole cents, that the stored limits are valid, and that the `.env` ceilings are set; any failure there blocks every entry. All limits live in one validated object (`limits.ts`): the starting values are defaults, an edit is stored as an override, and the ceilings cap both. An invalid stored edit blocks entries instead of falling back to a default that may be looser. The inbox runs it as a dry run on each agent suggestion (`dry-run.ts`), against the account snapshot and quote from just before the suggestion and the limits in force now, with a summary of how often each rule blocks. It stores nothing and sends nothing, and it assumes the four things that only exist when an order is sent: a fresh quote, regular hours, your approval and the kill switch off. While `.env` sets no ceilings it uses the suggested ones, labelled as such. The limits are edited in Settings > Risk limits (see Security > Approvals and limits). Approvals run the same checklist against the account now (see Approvals, built, below), and the executor runs it once more just before sending, told the approved number of shares: it then passes that exact order or fails, and never resizes it.

**Earnings-date rule (built 2026-12-20).** Rule 5 blocks a new entry when the symbol reports earnings from today through the blackout window (7 calendar days by default, at most 14), because a report can move the price past the stop overnight. Dates are US Eastern calendar dates. The worker stores the calendar in `EarningsEvent`, and the window each fetch covered per symbol in `EarningsCoverage`. The rule fails closed: no calendar, one fetched more than 4 days ago (`maxEarningsAgeDays`), or one that doesn't cover the whole window blocks too, since "no report found" only means something inside the window that was fetched. A fetch that returns a bad row for a symbol leaves that symbol's old coverage in place, so it goes stale and blocks rather than reading "no report" from bad data. Funds like SPY never report, so they pass once covered. Exits are never blocked by earnings. The dry run uses the calendar as fetched now. Both limits are editable like the others. The agent doesn't see earnings dates; giving them to it would be a challenger to test, not a change to the champion.

**Earnings results (built 2026-12-22, for reading only).** The same calendar answer carries each report's expected and actual profit per share. `EarningsEvent` keeps both, the fiscal quarter, and `actualSeenAt`, when Dawn first saw the result, so later work can't use a result before it was known. The figures can never cost Dawn a date: an odd one becomes unknown, both in the parser and in validation. A refresh keeps a known figure when the new answer lacks it, and ignores a result for a report still to come. The Screener shows one line per stock (`src/lib/earnings.ts`), using reports up to the run's date. `npm run earnings -- --backfill` (`src/lib/earnings-history.ts`) fetches the watchlist's last four 31-day windows, ending the day before the weekday fetch's own window. It records its runs as `earnings-history`, never deletes a report and never writes `EarningsCoverage`, so it can't loosen rule 5 or stand in for the worker's fetch. `--check` counts how far back the calendar goes (runs named `earnings-check`); it asks about past dates only for watchlist stocks that aren't on the research list. No rule, prompt or checklist item reads a result. Whether a beat is worth a rule is a separate, pre-registered test on the research list ([docs/research/earnings-v1-design.md](docs/research/earnings-v1-design.md), run 2026-12-22: none of three rules beat SPY, so the question is closed and results stay for reading only). Its results live in `ResearchEarnings`, which only `src/lib/research/earnings-fetch.ts` reads or writes, so they can't reach the Screener or the checklist.

**Day trades (built 2026-12-20).** Dawn avoids day trades: buying and selling the same stock on the same day. A small margin account with 4 or more in 5 trading days is flagged as a pattern day trader and restricted. Dawn is a swing trader, so a day trade would only happen by accident, when a stop or target is hit on the day of purchase. Two rules prevent that:

- **Entry rule 14** blocks buying a symbol already bought or sold today. Otherwise it counts possible day trades: those made in the last 5 trading days, plus each symbol bought today and not yet sold, since an emergency sale (below) could still make it one. Another buy must keep that within the budget (`maxDayTrades`, 2 by default, at most 3). Counting today's buys ahead of time means a bad day can't push the count past the budget.
- **The exit rule "Same day"** holds a sale on the day of purchase until the next trading day, unless the loss is severe: the price is at or below the purchase price minus `sameDayStopPct` of the planned stop distance (200%, twice the distance, by default; 150 to 500). Example: bought at $10.00 with the stop at $9.50; the stop sells that day only at $9.00 or below. A target is never sold on the day of purchase. On later days exits work as before, so a stop still crossed at the next open sells then.

Day trades are counted from the account's order history as Dawn reads it with each portfolio refresh (`BrokerOrder`, `day-trades.ts`), including orders you placed yourself. A filled buy and a filled sell of one symbol on one ET date count once per pair. "5 trading days" is read as the last 7 weekdays, a slight overcount. Dawn has a holiday calendar, but counting exact trading days would loosen this rule, so it doesn't use it here. The history has each order's creation time, not its fill time; the executor will record fills. Robinhood shows its own day-trade count in the app, which is the official one. The rules on pattern day trading may change; the budget is editable.

**Stock themes (built 2026-12-29).** Limits on each stock and on the number of stocks say nothing about how alike they are: three AI stocks at 25% each are 75% of the account in stocks that tend to fall together. Entry rule 11 caps one theme at `maxThemeBps` of equity (50% by default).

- **Where themes come from.** `src/lib/stock-themes/list.ts` has a fixed list of themes and a starting list for the watched stocks. The source is a judgment of what each company does, checked against how the stocks' daily prices moved together over the past year; whether they made money was never looked at. Official sectors were rejected because they put Apple with Nvidia, which barely moved together (0.03, against 0.55 on average inside "AI and chips"). Regrouping by price alone was rejected because groups would change by themselves and a new stock has too little history.
- **What counts.** Holdings, approved orders not sent yet, unfinished buys and the new order, the same figures as rule 10. Exactly the limit is allowed. An order over it is refused, not shrunk.
- **No theme.** A stock without one can't be bought. A holding without one counts toward every theme, since it could belong to any.
- **Correcting one.** Settings > Stock themes appends to `StockThemeChange`. A stock's first theme applies at once with no PIN, like adding it to the watchlist. Moving a stock can make room for a buy the limit would refuse, so it needs the PIN and waits for the next regular-session open. A theme can't be removed, which would get around the PIN.
- **What it can't do.** Prices can take a theme over the limit, and nothing is sold then. Different themes can still fall together, and the edges aren't clean: Tesla and Goldman Sachs moved with the chip stocks about as much as Oracle did. The list goes out of date without a warning, and it covers only the account Dawn trades.

**Entry rules, in order:**

1. Kill switch is off.
2. The symbol can trade now, in a session you have enabled for entries (see Trading hours).
3. Symbol is on the allowlist.
4. Symbol passed this run's screen and the backtest gate.
5. **Earnings date:** the symbol doesn't report earnings from today through the blackout window, and the stored earnings calendar is fresh and covers that whole window (added 2026-12-20).
6. Quote is fresh (age under a set number of seconds), and the bid-ask spread is under its maximum, which is tighter outside regular hours.
7. Stop and target re-verified against that quote: stop not already breached, reward-to-risk at or above the minimum.
8. Size computed against real account equity fetched now: risk per trade as a share of equity, divided by the distance to the stop, rounded down to whole shares, at least 1. Dawn never places fractional orders (decided 2026-12-18). When even one share would risk more than the per-trade limit, or cost more than the per-order maximum, the entry is skipped with a plain reason (for example "1 share risks more than your per-trade limit"); on a small account, high-priced volatile symbols will often be skipped.
9. Order value within the per-order maximum and within buying power minus the cash reserve, so cash after the fill stays at or above the reserve (Settings > Cash reserve).
10. Concentration: the position after fill stays under the maximum share of equity.
11. **Stock theme:** the stocks of one theme together stay within the maximum share of equity after the fill (see "Stock themes" below; added 2026-12-29).
12. Distinct symbols held under the maximum. Buying more of a symbol already held uses no new slot; rule 10 still caps its size (changed from an open-position count, 2026-12-19).
13. Realized loss and order count over the last 24 hours under their limits.
14. **Day trades:** the symbol wasn't bought or sold earlier today, and possible day trades stay within the budget (see "Day trades" above; added 2026-12-20).
15. **Price collar:** the limit price is within a set percentage of the last trade, so a bad quote or a bug can't send an order far from the market (SEC Rule 15c3-5's erroneous-order control).
16. **Throttle:** fewer than a set number of orders in the last 10 minutes, on top of the 24-hour count.
17. Your approval exists and has not expired, or auto-trading is on and the entry is within the auto-trading limits (below).

**Entry warnings** are shown in the inbox but don't block the order:

- **Wash sale:** the symbol was sold at a loss in the last 30 days. Buying it back now means that loss can't be deducted yet (see Stats and taxes).

**Exit rules:** position is held, quantity does not exceed what is held, a fresh quote confirms the stop or target was crossed (or the date, for the day-20 sale), on the day of purchase only a severe stop-out sells (see "Day trades" above), the exit's limit price passes the price collar, and no exit order for it is already open.

A failed rule blocks the order and is written to `RiskEvent`. There is no override path in code; changing a limit is done in the risk panel and is itself logged.

**Auto-trading** is an option that lets checklist-approved entries go out without waiting for you. It removes your approval, not the checklist: the agent still has no order tool, and the executor still submits only what the checklist approved.

- **Off by default.** Turning it on needs the PIN and takes effect at the next regular-session open. Turning it off is immediate and needs no PIN, and the kill switch turns it off too.
- **Its own, tighter limits** on top of the normal ones: a maximum order value and a maximum number of entries per day for automatic entries.
- **Needs a track record.** It can't be turned on until suggestion scoring has at least 30 scored agent picks (a setting), so it is switched on based on evidence, not hope.
- **Switches itself off** after a set number of losing trades in a row, or when the daily loss limit is hit, and sends a notification. Turning it back on needs the PIN again.
- **Visible.** Every automatic entry sends a notification and is marked "auto" in the inbox history and the audit log. The top bar shows when auto-trading is on.

### Trading hours

Robinhood offers trading outside regular hours, including an overnight market, so Dawn can't assume a market that opens at 9:30 and closes at 4:00.

- **Sessions come from the broker.** Regular hours, extended hours, and the overnight market, with their exact times and which symbols trade in each, are read from the Robinhood MCP or a session calendar, never hard-coded. The MCP probe (see Research) confirms what is available.
- **Entries only in sessions you enable.** Regular hours are always on. Extended and overnight sessions are off by default and turned on in Settings, because the backtest is built from regular-session bars and trading outside it has wider spreads and thinner volume. Entries outside regular hours must also pass a tighter spread limit.
- **Exits in every session the broker allows.** A stop or target crossed overnight exits then, rather than waiting for the open. (Built for regular hours only: Dawn doesn't read the other sessions from the broker yet, so for now it does wait for the open.) Protection still depends on this machine being on, which makes broker-side stop orders (open question 3) more valuable.
- **Limits over a rolling 24 hours.** With trading around the clock, "today" has no natural end, so the loss and order-count limits count the last 24 hours.
- **"Next session" means the next regular-session open.** Raising a limit or turning auto-trading on waits for it, so a riskier change never takes effect in the middle of a thin overnight session.
- **Agent runs stay scheduled** (for example, before the regular open and midday). Overnight runs are possible but off by default, to keep the Claude budget predictable.
- **All orders are limit orders**, which matters most outside regular hours, where brokers usually accept nothing else.

### 7. Order executor

Takes a checklist-approved order and submits exactly that.

- Goes through the CLI bridge with a plan of exactly one order call, built from the approved row. The gate rejects any other tool and any changed argument, so the relaying model can't alter the order.
- Before sending, it calls `review_equity_order` with the same parameters and checks the broker's preview against the approved row.
- Limit orders, with one exception: the stop that the broker holds is a stop market order, because a stop limit order might not sell at all in a fast fall (your decision, 2026-12-25). Entries use the checked limit price; Dawn's own exits use a marketable limit just through the bid so a falling stock still fills.
- Every submission carries an idempotency key derived from the suggestion id; the executor refuses a second submit.
- After submission it polls order status until filled, cancelled, or rejected, writing each transition.
- Robinhood may want your approval for an order in its app, even with its trade approvals setting off ("certain trades may still require your approval"). Its preview says so. Dawn then doesn't send the order, says why, and asks again later, so nothing is left waiting there. Any warning in the preview counts the same until it's known to be harmless. When both come at once, Dawn says both, because turning trade approvals off wouldn't settle the warning (seen on the real account 2026-12-31).
- It refuses to submit while Dawn's last reading of Robinhood's trade approvals setting is more than a day old, so a broken connection shows before an order is tried.
- Anything unexpected in an order run turns the kill switch on: the gate denies a call, a result arrives that the gate never claimed, or the broker's preview differs from the approved row.

**Built 2026-12-22, for a pretend broker only** (`src/lib/execution/`). It covers approved buys, and sales by the exit monitor (component 8). `make-broker.ts` is the one place that decides where orders can go: a demo database gets a made-up broker kept in memory, and any other database gets none, so its order process never starts. The bridge still refuses every order tool.

- **Sending** (`send.ts`), only in regular hours (the demo ignores this): read the price, account, orders and approvals setting now; run the whole checklist on them; compare the broker's preview with the approved order; write an `Order` row as `sending` in a transaction that rereads the approval and the kill switch; then send, once. Before that row exists, a failure means nothing is sent and it's tried again (each minute 5 times, then every 5 minutes) until the approval ends. After it exists, it's never sent again: `Order.suggestionId` is unique.
- **Four answers:** accepted, clearly refused (final), proven never made (`not-sent`), or anything else, which is `unknown`. After a proven skip, a buy ends, its approval used up. A sale or a stop gets a new try, a new order with a new id, after the same waits as a refusal.
- **Lost orders:** every order gets its own random id (`Order.key`), saved before it's sent and passed on as Robinhood's `ref_id`. An order in the account with that id is Dawn's, and one with another id isn't. Only when no id was read do the stock, side, shares, price and time decide. Dawn links an unknown order only if exactly one new order matches. With two possible matches it links neither, and the unknown-order check stops it. After 3 looks over at least 2 minutes without finding it, the kill switch turns on and stays on until you answer on Positions, with your PIN, that the order isn't in Robinhood. Until then it counts against every limit as if it had filled.
- **Following** (`track.ts`), every 30 seconds: status changes go through `state.ts`, a pure function in which a finished order never reopens and filled shares never go down. What hasn't filled is cancelled after 10 minutes (editable, 1 to 60) or at the close, or at once if the kill switch changes, you withdraw the approval, or the price reaches the stop. Bought shares are kept.
- **What stops Dawn:** a preview that differs, a reading that can't be right (more shares than ordered, an unknown state, a different order), a fill above the limit price, an order that can't be read for 5 minutes, or a cancel that hasn't worked after 5.
- **Its own process** (`worker/orders.ts`, started and restarted by the worker). An agent run can hold the main loop for 5 minutes, and a cancel can't wait. It also needs its own database connection: Prisma gives a process one SQLite connection, and a plain write made while another loop's transaction is open is undone if that transaction rolls back (measured 2026-12-22).
- **Robinhood's order tools** (`src/lib/broker/robinhood-orders.ts`, built 2026-12-25, **not connected**: only its tests and the preview command use it, and a test fails if anything else does). It sits behind the same interface as the pretend broker. Every order names the account, whole shares, prices in cents and regular hours. Buys and sales are limit orders for the day (`gfd`), and stops are stop market orders until cancelled (`gtc`; left out, Robinhood would end them at the close). The preview has to repeat the stock, side, type, shares and price, or the kill switch turns on. The answer to an order needs an order id, and whatever it repeats has to match. A cancel only counts once the order list shows it.

**The preview command** (`npm run order:preview -- SYMBOL`, `src/lib/broker/order-rehearsal.ts`, built 2026-12-30). You run it by hand, in market hours, to see Robinhood's real answers to a preview, which it calls simulating "a stock order without placing it". It reads the price and account and asks for two previews of one share, a buy and a stop, through the code a real order would use. Then it prints whether Claude made each call, whether Dawn's reading matches the order, any approval or warning, the answer's structure and the tokens used. Every digit in Robinhood's text is masked, and nothing is saved.
- **It can't place an order.** It stops if Claude can see any tool that can change something, so your deny rules for placing and cancelling stay in place. Its own code passes on only the preview tool, and the gate allows only the one planned call.
- **It needs one deny rule taken out,** for `review_equity_order`, and reminds you to put it back. `npm run audit:all` fails until you do.
- **First real run 2026-12-31:** Claude made every call, and Dawn read both answers correctly. Five runs used 147,000 tokens. The answers showed:
  - Stock, side, type, shares and price come back as sent. **How long the order lasts and its hours don't.** So a preview can't confirm that a stop stays until cancelled. The order list has to, after the stop is placed.
  - Robinhood gives its reason for wanting your approval. For your own trade approvals setting, that's `account_setting`. For any other reason, Dawn no longer tells you to change the setting.
  - Too little money is the warning `EQUITY_NOT_ENOUGH_BP`. It came together with the approval request.
  - **The stop had no warning, though the account holds none of that stock.** An answer without a warning doesn't mean the order makes sense. Dawn's own check of the shares it holds is what stops such a sale.
  - Robinhood adds advice for Claude: when an order needs approval and has no warning, place it at once without asking. Dawn never acts on that text, and the gate allows only the planned call. Your deny rules are what stop other Claude sessions from following it.
- **What it can't show:** how Robinhood answers a placed, refused, filled or cancelled order.

#### Before a real order

Robinhood documents the inputs of its order tools (read 2026-12-25), but not the answers. The preview's was seen on 2026-12-31. Dawn's reading of the others comes from public reports, so a real one may stop Dawn at first, on purpose. These have to be seen in one small supervised order, or in a rehearsal of a real split:

- A stop's answer when placed, and how the order list shows it, including that it lasts until cancelled. (Its preview was seen on 2026-12-31.)
- A preview with trade approvals off. Both real ones so far had them on.
- That the `ref_id` in the order list is the one Dawn sent (the list does have that field). If it gave another, a lost order would look like someone else's.
- What a refusal looks like, and what sending one `ref_id` twice returns. Dawn never does that on purpose.
- Which other warnings your account shows, and which are harmless. `EQUITY_NOT_ENOUGH_BP` (too little money) isn't: the order should wait. Until then each one blocks the order, sales and stops included.
- What a trading halt looks like in `get_equity_tradability`. The rest of that answer was read on 2026-12-27. Dawn treats any filled `internal_halt_*` field as a halt.
- Whether a normal split cancels a stop.
- Whether Claude makes the calls that place and cancel. It made both previews on 2026-12-31. Robinhood's own text tells it to check with you first in some cases, and Claude may refuse. That looks like a skip: safe, but no order.
- How often calls are skipped, and how much of your Claude plan orders use. Their usage has to be recorded like that of other runs. Expect about 28,000 tokens per read, roughly 10 runs for a buy and its stop, and about 26 looks a day (an estimate).
- How only Dawn's order process gets the order tools once your deny rules change.
- A way to settle an order stuck on an impossible reading.

### 8. Exit monitor

Runs in the worker whenever any session that can trade a held position is open, every minute or so. For each open position it fetches a fresh quote, checks it against the stored stop and target, and sends an exit through the exit checklist and executor. Exits do not wait for your approval.

Because it runs locally, it only protects positions while the machine is on. The Robinhood MCP supports stop market and stop limit orders, so each entry also gets a broker-side stop, and protection doesn't depend on this process. Stops only work during market hours.

On the day of purchase the exit checklist holds ordinary stop-outs and targets until the next trading day (see "Day trades" under the checklist). The broker-side stop follows the same rule: on the day of purchase it sits at the severe level, and the monitor moves it to the normal stop at the next regular-session open. That keeps the position protected against a collapse even with the machine off, without an ordinary dip becoming a day trade.

**Built 2026-12-22, for a pretend broker only** (`src/lib/execution/exits.ts`). It runs in the order process, between following orders and sending buys. Stops held by the broker were added 2026-12-25 (below).

- **What it watches** (`entries.ts`): each filled buy of Dawn's own, less what its sales sold. Shares Dawn didn't buy have no row, so they can't be sold. A sale is never for more than the account shows, rounded down to whole shares.
- **Stops held at the broker** (`stops.ts`, built 2026-12-25, still only with the pretend broker). They protect the shares while the PC is off. A broker says whether it can hold stops (`holdsStops`); with one that can't, Dawn watches the price itself, as before.
  - **One stop per buy,** for the shares it bought, placed as soon as the buy finishes: at the severe level on the day of purchase, and at the approved stop from the next open. Buy at $20 with a stop at $19, and it waits at $18 that day and at $19 after that.
  - **Never two offers of the same shares.** Before Dawn sells at the target or on day 20, or moves a stop, it cancels the old one and waits until the broker shows it's gone. Then it reads the price and account again and starts over with what's left. The database refuses a second unfinished sale of one buy (`Order_one_open_sale`).
  - **When the price reaches the stop, the broker sells it,** and Dawn only follows. It never adds a sale of its own. If the stop hasn't sold after 5 minutes, as in a trading halt, you get an alert.
  - **No clear answer** is handled as for every order: looked for, never sent again, and no other sale of those shares until it's settled. A stop missing from 3 looks in a row turns the kill switch on. So does one the broker would end at the close.
  - **Refused, ended by the broker, or never sent** (Claude skipped the call): Positions says no stop is held, an alert follows after 5 minutes, Dawn checks the price every minute and sells at the level itself, and it tries again after 1, 2, 3, 4 and then every 5 minutes. No stop is placed while Dawn can't tell whether the stock split.
  - **The kill switch and "Halt everything" both leave stops where they are.** Taking one away would only leave the shares unprotected. After "Halt everything", Dawn places, moves and cancels nothing, and only looks.
  - **No protection, no buy.** Unless Robinhood's trade approvals setting reads as off, a stop would wait for your tap, so nothing is bought from a broker that holds stops.
  - **What's left:** a stop doesn't promise a price; it does nothing outside market hours; there's none for the moment between the old one's cancel and the next order; and if the PC is off the morning after a buy, the stop stays at the lower level until Dawn runs.
- **When:** one read of every held stock's price, in regular hours. Every 15 minutes while the broker holds each stop, since each read of a real account costs Claude tokens; every minute if any stock has no stop, is within 2% of its target or is on day 20; or if a stop is selling; and always at the open. While Dawn has to sell something itself, every pass (30 seconds). After the close, one look finds a stop that sold late.
- **Each sale** reads the price and account again, runs `checkExit`, and compares the broker's preview. Then it writes the row and rereads "Halt everything", the shares left, other open orders and shares sold meanwhile, in one transaction. Then it's sent, once. These last steps are the same code as for buys (`submit.ts`).
- **Its price** is 0.1% under the bid, never further from the last trade than the collar, and never under the target for a target sale. With no bid it's the collar's low end.
- **Held up by the broker** (it wants your approval, or has a warning): the sale isn't sent. At the target or on day 20 its stop goes back, and Dawn asks again after 15 minutes. At the stop, with none held, it asks every minute. Positions says why, and an alert follows after 5 minutes.
- **Not filled after a minute:** cancelled. Only a confirmed cancel frees the next try, which checks everything again. If the price is back above the stop by then, the shares left are kept, with the same stop.
- **No clear answer:** handled as for a buy, so the shares may go unprotected until you answer on Positions. Selling again could sell twice.
- **An open buy of the same stock** is cancelled first, and no new one is sent while a sale is due.
- **A severe loss on the day of purchase** is measured from the approved price, not the fill. A buy that fills cheaply on a falling price can sit right at its stop, where any move would look severe (found by the random-sequence test).
- **Day 20 (built 2026-12-23).** A stock that has reached neither level is sold near the close of its 20th trading day, counting the day it was bought as day 1 (`src/lib/checklist/hold-limit.ts`). The sale starts 15 minutes before the close, early closes included, to leave time for several tries. If Dawn wasn't running then, it sells at its first check in regular hours after that. The exit checklist checks the date itself, a stop or target comes first, and on a day when more of the stock was bought the sale waits for the next trading day. The number is the backtest's own `maxHoldingBars`, so the gate describes what Dawn does. It's part of the tested rule, not a risk limit, so it isn't in Settings. You had first chosen to hold instead (2026-12-22). A pre-registered test compared the two, and swapping into a stronger stock from day 20 ([hold-v1](docs/research/hold-v1-design.md#result), `npm run research:hold`). Neither beat the 20-day sale: holding earned 4.2 points a year less, and swapping 0.5 less. A second test compared trailing stops and a fixed loss limit with this stop and target ([exit-v1](docs/research/exit-v1-design.md#result), `npm run research:exits`). None passed, so the stop and target stay as they are.
  - A market closure nobody announced ahead isn't in Dawn's calendar until it's added by hand, so the sale could come a trading day early.
  - The backtest sells at the exact close and Dawn up to 15 minutes before it, so the two prices differ a little.
- **Stock splits (built 2026-12-23, `src/lib/splits/`).** After a 2-for-1 split, $10 against a $19 stop looks like a crash. Before every sale Dawn first checks whether the stock split. If it did, Dawn saves the split instead of selling, and the next pass, seconds later, compares the price with the stop at the same percentage ($9.50).
  - **First proof, past prices.** A crash changes today's price. A split also changes past ones, because the broker adjusts its history. At least 5 stored daily closes must have moved, and 4 in 5 of them must fit one real split ratio to the cent. The daily price fetch makes the same check before it overwrites anything, so it usually finds a split first. No size of price drop counts as proof.
  - **Second proof, the share count,** for when the history is late: the account shows the shares a split would give compared with its last reading before today, no order explains it, and the price moved to match. A broker may pay cash for part of a share, so only common ratios count.
  - **Neither proof:** a price at the stop still sells, since that's the real crash the stop is for. A target or the 20-day sale waits, asks again every 5 minutes and alerts you if the past prices or the share count don't add up, or the price is over 1.5 times the last close, because a reverse split could make both the gain and the share count wrong.
  - **Saving** (`store.ts`): one transaction adds a `StockSplit` row, rescales the stock's stored bars and clears its 15-minute candles, but only if the closes that proved it are still what's stored, so it can't happen twice. It waits while an order in that stock is unfinished. A stop held at the broker is cancelled for it, and a new one is placed on the new scale.
  - **Reading old numbers:** an order is never changed. `openEntries` works out today's shares, stop, target and cost from the splits found after it was placed, and everything uses those. So do losses from sales and the agent's scores. A suggestion made the day a split was found isn't scored, because its scale is uncertain.
  - **Part of a share** that a split leaves over is shown on Positions as yours to sell. Dawn sells whole shares only.
  - **Buys:** a pick from before a split can't be approved or sent, and a buy waits when the broker's past prices don't match Dawn's.
  - **Late history:** for 7 days after a split that only the share count proved, past prices still on the old scale are held back. After that the prices win, since the share count must have been wrong.
  - **Not known yet:** how fast Robinhood updates its history and share counts on the day of a split. If both are late, a split still looks like a crash and Dawn sells at a fair price. A rehearsal on a real split is needed before a real order. The saved time and proof of each split will show how it went.
  - **Not covered:** a spin-off or a very large special dividend also drops a price without a split, and Dawn would sell. If past prices change in a way no split explains, the stock keeps its old bars, goes stale and is reported on every fetch; nothing clears that by itself.
  - **A stop the broker leaves as it was** after a normal split could sell everything at the new, lower price before Dawn looks. Robinhood says it cancels open orders on a reverse split; a normal one isn't confirmed. The rehearsal has to show it.

### 9. Dashboard

- **Watchlist:** symbols, last price, day change, latest score.
- **Chart:** candles with selectable interval, stop and target lines, markers where suggestions and fills happened. Daily and weekly candles are built (2026-12-23); weekly ones are joined from the stored daily bars (`weeklyCandles` in `src/lib/dashboard/markets.ts`), so they cost no extra fetch. A day's candle appears after the 8 AM ET fetch the next trading morning, when Robinhood has published it. The lines and markers aren't built.
- **1D price line (built 2026-12-23, `src/lib/dashboard/day-line.ts`):** a stock's price through one trading day, from the quotes the worker already saves, so it adds no fetch: about one every 15 minutes in market hours and one an hour outside them. A trading day runs from 8 PM ET the evening before to 8 PM ET, as the broker's previous close does. The finished day stays on the chart until 4 AM ET, and a day without prices shows the last one that has some. The change is measured from the broker's previous close, like the figure under the price.
- **1D and 1W candles (built 2026-12-24 and 2026-12-25, `src/lib/ingest/candles.ts`, `src/lib/dashboard/day-candles.ts`):** 15-minute candles for regular market hours, shown by default on 1D, with the line one click away. 1W shows the last 5 trading days of them, counting today once it has one, and measures the change from the daily close before the first.
  - **Fetching:** when quotes are due, the worker adds one optional history request to that run, covering every quoted stock from the open 5 trading days back to the last finished quarter hour. Asking for the whole week each time fills any gap and picks up corrections, and 75 stocks still fit in one answer. While the market is closed it asks only if one of the 5 days has no last candle, or a stock with a daily bar this week has no candles, so normally once after the close. A retry after a failed quotes run goes without it.
  - **Saving:** a candle needs positive prices, a consistent high and low, a start on a quarter hour inside a trading day's market hours, and a stock Dawn asked for. Unfinished and gap-filling candles are skipped. Only new or changed ones are written, and a successful fetch removes those older than 14 days. The result gets its own `IngestRun` row (`candles`); the cost and tokens are in the quotes row, because it was the same run.
  - **Reading:** only the 1D and 1W charts read `IntradayBar`. Saving a split clears that stock's rows, which are then fetched again on the new scale. `tests/candles-chart.test.ts` lists the files allowed to name it. A missing candle leaves a gap.
- **Account chart (built 2026-12-23, `src/lib/dashboard/account-history.ts`):** the account value over 1D, 1W, 1M, YTD, 5Y or All, in market time, from the portfolio readings Dawn has stored. A span is measured from the last reading before it, so 1D matches the "today" figure. Up to a week shows every reading (at most 160 points), and longer spans show the last one of each day (at most 500).
  - The broker's tools give today's value only, so history starts with Dawn's first reading. Until a span is full it says "since" that date.
  - It shows dollars and no percentage. Dawn doesn't record deposits or withdrawals yet (`CashFlow` is planned), so a change isn't a return, and the text says so.
- **Portfolio:** positions, cost basis, unrealized P/L, account value over time.
- **Screener:** every screened symbol for a run with its score, indicator values, backtest hit rate and sample count (labeled in-sample), and the exact rule that passed it over.
- **Suggestions inbox:** each proposal with thesis, risks, the computed order, and the checklist result. Approve shows the exact order and asks for a second confirm.
  - **Approvals, built 2026-12-21** (`src/lib/approvals/`). Only the agent's own picks from a gated run can be approved. `check.ts` runs the real checklist against the latest stored price and account, each at most 75 minutes old, with the real limits, `.env` ceilings and kill switch, and counts orders you've already approved as if they were placed. A price seconds old, regular hours and your approval itself wait for the executor, which runs the whole checklist again. An approval holds one exact order: if the order changed since the page loaded, it's refused and you see the new one. `approve` checks the PIN, then writes first in a transaction and checks everything again inside it. One open approval per stock.
  - **What ends an approval:** you withdraw it (no PIN), it expires, or the kill switch changes at all after it. Each approval stores the newest `KillSwitchChange` id, so this doesn't depend on the clock, and turning the switch off never brings one back. `liveApproval` in `store.ts` is the only function the executor may read. Once an `Order` exists for a suggestion, its approval can't be sent again; withdrawing it then cancels what hasn't filled.
  - **Expiry:** at the regular close of the day the suggestion was made (4 PM ET, 1 PM on short days), or of the next trading day if it was made after the close. Waiting, blocked and expired are worked out when read, never stored, so a stopped worker can't leave an old suggestion approvable.
  - **The executor** sends exactly what you approved or nothing (see component 7). If the fresh check would allow fewer shares, or the price moved too far, nothing is sent, and the inbox says why.
  - **Practice answers:** a research-mode pick can never be approved. It takes a Yes or No instead, kept in its own table, and the Agent page compares the two groups ([docs/research/practice-answers.md](docs/research/practice-answers.md)).
- **Picks, built 2026-12-22** (`src/lib/picks/`): stocks you choose yourself, scored after 21 trading days against SPY and against the 5 stocks on that day's watchlist whose usual daily move was closest. The method and pass mark are in [docs/research/my-picks.md](docs/research/my-picks.md), and `policy.ts` holds the same numbers.
  - `store.ts` can only add a pick, mark it sold once, or withdraw it before its scoring starts. A unique `openKey` keeps one open pick per stock, even for two clicks at once.
  - `score.ts` works everything out when the page loads, from stored daily prices, and stores no result. A missing price leaves a score waiting.
  - `prices.ts` tells the worker which extra stocks need daily prices. A jump of 30% or more between prices fetched at different times may be a stock split, so the worker fetches that stock's history again, and the score waits until then. Since 2026-12-23 the fetch itself finds most splits first (component 8), so this mainly covers prices stored before that.
  - Nothing in the agent, its MCP server, the screen, the checklist, approvals or order code reads a pick, and a test checks that.
- **Agent log:** runs, cost, failures.
- **Risk panel:** limits, today's usage against them, the log of limit changes, the auto-trading switch, and the kill switch. The limits, their usage and the change log are built, in Settings > Risk limits (2026-12-21); the auto-trading switch comes with the rest of phase 5. The kill switch stops agent runs and new entries and cancels Dawn's own unfilled entry orders; exits and broker-side stops keep running so open positions stay protected. It turns on by itself, with a notification, on an order Dawn didn't place (see Security > Account) or anything unexpected in an order run (see component 7). A separate "halt everything" also stops exits.
  - **Kill switch, built 2026-12-21** (`src/lib/kill-switch.ts`): on from the header (no PIN) or `npm run kill-switch -- --on`, off only in Settings with the PIN. It's enforced in the transaction that starts an agent run and again in the one that saves its picks, and before the quotes fetched for a run. It turns on by itself for an order Dawn didn't place, right after the portfolio refresh that found it and again on every worker tick, and can't be turned off until those orders are marked as seen. `KillSwitchChange` is append-only and its newest row is the state; an error reading it counts as on. It also turns on for a problem with one of Dawn's own orders, blocks every new one, and cancels the unfilled part of any that's open (2026-12-22, see component 7). "Halt everything" (2026-12-22) is the same switch with `haltsExits` set: it can be added while the switch is already on, exits stop and an open sale is cancelled, and turning the switch off ends both. If the switch can't be read, exits count as halted, because then no order could be written down either.
- **Stats and taxes:** see component 10.
- **Health panel:** time of the last data refresh, agent run, and backup, and whether the broker connection is up. Anything stale is shown as a warning.

Phase 2 built the shell (header, dock, every route), Today (account value, health panel, activity, Dawn's Claude use; later the cash reserve line, its billing-day reminder, and the cycle goal panel), Markets (watchlist with 30-day lines, candle chart with TradingView Lightweight Charts, add and remove), Positions, and Settings > Appearance. The other screens say which phase fills them. Screens read the database per request (`await connection()` inside `<Suspense>`), so the static shell never holds account data. The queries are in `src/lib/dashboard/`.

### 10. Stats and taxes

Profit tracking and tax estimates, computed from the order, fill, and cash-flow records. The tax numbers are planning estimates, not tax advice: the broker's 1099-B is the official record, and the real tax owed depends on your whole situation. The page says so.

**Profit stats:**

- Realized and unrealized P/L, net of fees.
- Return against SPY over the same period.
- Trade stats: win rate, average win against average loss, expected profit per trade, profit factor (total gains divided by total losses).
- Maximum drawdown, the largest drop from a peak. This is the number to check before raising any limit.
- P/L net of AI cost: the Claude spend already logged on every agent run, subtracted.
- Breakdowns by month, symbol, and rule-set version.

**Tax estimates:**

- **Lots:** each buy is a lot with its own cost and date. Sells are matched oldest first (FIFO), as Robinhood does by default.
- **Short and long term:** shares held a year or less give short-term gains, taxed as ordinary income. A swing-trading system will produce almost all short-term gains.
- **Wash sales:** a loss on a sale is disallowed (deferred into the new lot's cost) when the same stock is bought within 30 days before or after. The page flags each one, and the checklist warns before an entry would cause one.
- **Set-aside estimate:** short-term gains times a rate you enter yourself (bracket plus state), shown as "keep about this much aside". The app does not guess your rate.
- **Year-end check:** a view that lines up the app's realized totals with the 1099-B, so any difference gets explained.

**Reconciliation:** all broker activity is imported, not only Dawn's own orders, so a trade made by hand still counts. A daily check compares Dawn's positions and cost basis with the broker's and flags any mismatch. Deposits, withdrawals, dividends, and fees are recorded as cash flows; without them a deposit would look like profit.

Lot matching and wash-sale detection are pure functions, tested against hand-worked examples.

### 11. Operations

- **Backups** (`src/lib/backup/backup.ts`, `npm run backup`):
  - Each night after 1 AM ET (or at the first chance after, if the machine was off), the worker copies the database with SQLite's `VACUUM INTO` to `dawn-<date>.db`. The copy is written under a temporary name and renamed when complete, so a half-written file never counts.
  - Backups go to `DAWN_BACKUP_DIR` (default `Dawn/backups` in your home folder), in a subfolder per database, so a demo database never mixes with the real one. The last 30 nightly ones are kept.
  - `npm run backup` always makes a new copy, `dawn-manual-<date>-<time>.db`, so the one made before a migration is up to date. The last 10 are kept, and they never replace or stand in for a nightly one.
  - Once a week the worker restores the newest backup into a temporary folder and reads it back: `PRAGMA integrity_check`, the same migrations as the live database, and row counts. The audit hash-chain check joins it in phase 5. A failed check is retried the next day. A backup that was never restored is not known to work.
  - Each backup and check is recorded in `MaintenanceRun` for the health panel.
  - To restore: stop the worker and the app, copy the chosen backup over `dawn.db` (keep the old file until you've checked the restored one), delete any `dawn.db-wal` and `dawn.db-shm` next to it, then start the app.
- **Notifications:** Windows desktop notifications from the worker for "approval waiting", "auto entry placed", "exit filled", "limit hit", "auto-trading switched off", and "system halted". Entry approvals expire, so an unseen suggestion is a lost trade. Notifications say only what needs attention, never amounts, symbols, or account details, and approving always happens in the app. Phone push is optional and off by default, because it sends data through an outside service.
  - **Built 2026-12-21** (`src/lib/alerts/`): Dawn stopped itself, new suggestions, agent needs attention, prices aren't updating, and backup problem, sent at the end of each worker tick; `scripts/worker-service.ps1` alerts when it gives up on a crashing worker. "An order is waiting for your approval" was added with approvals and replaces the new-suggestions alert for that run. The order alerts came with the executor (2026-12-22): one when an order problem stops Dawn, which can't be turned off, and an optional one when an order finishes. An optional alert says when a stock you watch or Dawn holds has split (2026-12-23). Text is fixed and passed to `scripts/notify.ps1` as data. `Alert` holds one row per event under a unique key, claimed before sending, so an event alerts once; a failed one is tried 3 times, 5 minutes apart, and nothing over 12 hours old is sent. Windows shows the sender as "Windows PowerShell" until the phase 6 app. Do Not Disturb hides alerts, and a sleeping PC or a stopped worker sends none.
- **Replay:** `npm run replay -- --date <day> --rules <version>` reruns the pipeline for a past day from stored data: screen, gate, the recorded agent output (or a new run, if asked), and the checklist against that day's stored state. It writes to a separate replay database and has no executor, so it can never place an order. It reproduces bugs and shows how another rule-set version would have behaved.
- **Demo mode:** `npm run demo` starts the app on a separate demo database seeded with a few months of generated data for fictional ticker symbols: watchlist, screens, suggestions, trades, stats. The agent is disabled, orders go to a pretend broker that fills one sample order in steps and never fills the other, and a banner says "Demo data". This lets anyone who clones the public repo see every screen without a Robinhood account. The seed grows phase by phase.
- **Cost limit:** a monthly Claude budget, enforced in code like the risk limits. Once it's spent, agent runs stop until the next month.

## Data model

Prisma models, in `prisma/schema.prisma`.

| Model | Key fields |
|---|---|
| `Symbol` | `symbol`, `name`, `onWatchlist` |
| `Bar` | `symbol`, `interval`, `ts`, `open`, `high`, `low`, `close`, `volume`, `fetchedAt` |
| `IntradayBar` | `symbol`, `ts` (start of the 15 minutes), `open`, `high`, `low`, `close`, `volume`, `fetchedAt`. Regular market hours only, kept 14 days, read only by the 1D and 1W charts |
| `Quote` | `symbol`, `ts`, `last`, `bid`, `ask`, `previousClose`, `fetchedAt` |
| `PortfolioSnapshot` | `ts`, `accountValue`, `cash`, `buyingPower` |
| `Position` | `snapshotId`, `symbol`, `quantity`, `avgCost` (empty while Robinhood is still reconciling), `marketValue` |
| `ResearchEarnings` | `symbol`, `reportDate`, `timing`, `fiscalYear`, `fiscalQuarter`, `epsEstimate`, `epsActual`, `fetchedAt`. The research list's past results; nothing live reads them |
| `ResearchEarningsWindow` | `group`, `fromDate`, `throughDate`, `rejected`, `fetchedAt`. Dates already fetched; the test refuses to run while any are missing |
| `IngestRun` | `kind` (bars, quotes, portfolio, candles, earnings, or a research or by-hand kind), `provider`, `startedAt`, `finishedAt`, `status`, `written`, `rejected`, `costUsd`, `inputTokens`, `cacheWriteTokens`, `cacheReadTokens`, `outputTokens` (empty when not reported), `detail` |
| `PlanLimit` | `window` (five_hour or seven_day), `usedPct`, `resetsAt`, `readAt`. The newest reading of each limit on your Claude plan |
| `MaintenanceRun` | `kind` (backup or verify), `startedAt`, `finishedAt`, `status`, `file`, `detail` |
| `ScreenRun` | `id`, `ts`, `asOf`, `kind` (live or replay), `ruleSetVersion`, `validationVersion`, `config` (JSON), `cacheKey` (input fingerprint), `sourceIngestId`, `watchlistKey` |
| `ScreenState` | `kind` (live), `runId`; the active live snapshot, independent of snapshot creation order |
| `ScreenResult` | `screenRunId`, `symbol`, `barAt`, `score`, `indicators` (JSON), `rules` (JSON), `passed`, `failedRule`, `stop`, `target`, `eligible` (screen and both gates passed), `gateFailure` |
| `BacktestResult` | `screenResultId`, `period` (in-sample or holdout), `samples`, `hits`, `pending`, `hitRate`, `hitRateLow` and `hitRateHigh` (Wilson interval), `avgNetReturnPct`, `passed`, `failedRule`, `trades` (JSON); versions and costs live on the parent `ScreenRun` |
| `AgentRun` | `id`, `screenRunId`, `startedAt`, `finishedAt`, `status` (running, ok, failed, skipped), `detail`, `promptVersion`, `candidatePolicy` (gated, or screen-only in research mode), `model`, `sessionId`, `costUsd`, the same four token counts, `reservedCents`, `runningSlot` (one live run at a time), `scheduleKey` (one attempt per slot), `ownerPid`, `seed`, `benchmark`, `benchmarkPrice`, `context` (JSON), `rawResult` |
| `Suggestion` | `id`, `agentRunId`, `source` (`agent`, `strongest_trend` or `random`), `pairIndex`, `symbol`, `thesis`, `risks`, `confidence`, `status`, `createdAt`, `sessionDate`, `priceAtSuggestion`, `priceObservedAt`, `stop`, `target`. Always `proposed`: what happened to it is in `Approval` or `PracticeAnswer` |
| `Approval` | `suggestionId` (unique), `decision` (approved or rejected), `decidedAt`, `expiresAt`, `symbol`, the exact order (`quantity`, `limitCents`, `stopCents`, `targetCents`), `switchId`, `note`, `withdrawnAt`. Never deleted; `withdrawnAt` is the only field updated after the approval is saved |
| `PracticeAnswer` | `suggestionId`, `yes`, `answeredAt`. Never read by anything that handles orders |
| `MyPick` | `id`, `symbol`, `reason`, `note`, `bought`, `watched` (the watchlist when it was logged), `createdAt`, `withdrawnAt`, `soldAt`, `saleReason`, `openKey` (the symbol while open, unique). Never read by the agent or anything that handles orders |
| `RiskEvent` | `ts`, `suggestionId`, `orderId`, `rule`, `detail`. One row per refused approval, one each time the reason an approved order can't be sent changes, and one a day for each rule that holds up a sale (`orderId` is the buy) |
| `Order` | A buy: `suggestionId` (unique, so one buy per suggestion). A sale: `entryId` (the buy it sells; at most one unfinished sale each), `attempt` (unique with `entryId` and `type`) and `reason` (stop, target or time). Both: `key` (unique and random; Robinhood's `ref_id`), `type` (limit, or stop for one held at the broker), the exact order (`symbol`, `side`, `quantity`, `limitCents`, which for a stop is the price that triggers it, `stopCents`, `targetCents`), `switchId`, `status` (sending, unknown, open, filled, cancelled, rejected or not-sent), `brokerId`, `startedAt`, `cancelAfter`, `cancelReason`, `cancelAt`, `looks`, `lastLookAt`, `filledQty`, `avgFillPrice`, `finishedAt`, `problem`, `problemAt`. Written before the order is sent, never deleted |
| `OrderEvent` | `orderId`, `at`, `status`, `filledQty`, `detail`. Everything that happened to an order; append-only |
| `RiskLimitChange` | `key`, `oldValue`, `newValue`, `riskier`, `requestedAt`, `effectiveAt`, `cancelledAt`. One row per change, never deleted; the limits in force are the defaults with the latest change per limit whose `effectiveAt` has passed and that wasn't cancelled. `cancelledAt` is the only field ever updated, and only while the change is pending |
| `StockThemeChange` | `symbol`, `oldTheme` (null when it had none), `newTheme`, `requestedAt`, `effectiveAt`, `cancelledAt`. One row per correction to a stock's theme, kept like `RiskLimitChange`; with none, the starting list in `src/lib/stock-themes/list.ts` applies. A stored theme this version doesn't know leaves the stock with none, which blocks buying it |
| `ExitCheck` | `entryId` (the buy), `checkedAt`, `lastCents`, `dueSince`, `rule`, `detail`, `updatedAt`. The exit monitor's last look at one position; overwritten each time |
| `StockSplit` | `symbol`, `num`, `den` (2 and 1 for a 2-for-1), `foundAt`, `proof` (prices or shares). Append-only. A number written before `foundAt` is on the old scale; the stored bars never are |
| `KillSwitchChange` | `at`, `on`, `source` (you, terminal, unknown-order, or order-problem), `haltsExits`. Append-only; the newest row is the state, and no rows means off |
| `Alert` | `key` (unique, one per event), `kind`, `createdAt`, `tries`, `lastTryAt`, `shownAt`, `error`. Never holds the text or any data from the event |
| `AlertPreference` | `kind`, `on`, `changedAt`. No row means on |
| `PinCredential` | `id` (always 1), `hash`, `salt`, scrypt cost (`costN`, `costR`, `costP`), `setAt`, `failedAttempts`, `lockedUntil`. Never the PIN itself |
| `SecurityEvent` | `ts`, `kind` (pin-set, pin-changed, pin-reset, pin-wrong, pin-locked), `detail`. Never holds a PIN |
| `SuggestionScore` | `suggestionId`, `horizonDays`, `returnPct`, `benchmarkReturnPct`, `excessReturnPct`, `observedAt`, `computedAt` |
| `Lot` | `id`, `symbol`, `acquiredAt`, `quantity`, `quantityRemaining`, `costPerShare`, `washSaleAdjustment` |
| `RealizedGain` | `lotId`, `sellOrderId`, `quantity`, `proceeds`, `costBasis`, `gain`, `daysHeld`, `term` (short or long), `washSaleDisallowed` |
| `CashFlow` | `ts`, `kind` (deposit, withdrawal, dividend, fee), `amount`, `symbol` |
| `CashReserve` | `id` (always 1), `amountCents`, `dueDay`, `remindDays`, `updatedAt`. Cash kept back for the Claude subscription; with no row, $20 on the 20th with a 3-day reminder |
| `CashReserveChange` | `ts`, old and new `amountCents`, `dueDay`, `remindDays`. Appended on every change, never edited |

Baseline suggestions (`source` of strongest trend or random) are only ever `proposed` and scored. A suggestion moves one way: waiting or blocked, then approved, rejected or expired, and once sent, its `Order` goes from sending to open to filled, cancelled or rejected. Unanswered suggestions expire at the market close, so a stale price is never executed.

SQLite has one writer at a time: the API and the worker write, the MCP tool server only reads, and WAL mode keeps reads from blocking.

## Trade lifecycle

```mermaid
sequenceDiagram
    participant W as Worker
    participant A as Agent (Claude CLI)
    participant C as Checklist
    participant U as You
    participant R as Robinhood MCP
    W->>R: ingest quotes, bars, positions
    W->>W: quant screen + backtest gate
    W->>A: start run with survivors
    A->>W: proposals (JSON)
    W->>C: check each proposal
    C-->>U: inbox shows order or failed rule
    U->>C: approve
    C->>R: fresh quote + equity, check again
    C->>R: place order (exact params)
    R-->>W: fill
    W->>R: exit monitor: quote vs stop/target
    W->>C: exit check
    C->>R: exit order
```

## Suggestion scoring

Every suggestion, approved or not, records the price when it was made. A nightly job computes its return at 1, 5, and 20 trading days and compares it with SPY over the same window. The dashboard shows hit rate and average excess return.

This is the out-of-sample counterpart to the backtest: the backtest says how the rules did on history they were tuned on, and scoring says how proposals do on days that hadn't happened yet. Limits are raised only on this evidence.

Agent picks are shown next to the two baseline picks (strongest trend and random) scored the same way. That comparison answers the project's most interesting question: does the agent add anything beyond the quant screen? Strongest trend is the stock furthest above its 50-day average, in its own daily swings (ATR): a one-line rule for the agent to beat. The screen's score can't be that rule, because every stock that passes scores 100. When only one stock passes, all three picks have to match, so Agent also counts the picks that had a choice.

## Earnings scoring and self-improvement

The goal panel and dollar scoring are built; the rest is designed only. The champion and challenger loop starts after open question 5 (the validation gate) is settled. Until a symbol passes the gate, only research-mode picks are scored.

**The goal.** Earn the cash reserve, $20 a month by default (Settings > Cash reserve, e.g. $100 for a larger Claude plan), each billing cycle: the day after one billing date through the next. Today already shows the goal, the days left, and the monthly return it needs on the current balance (`src/lib/reserve.ts`). It says when that return isn't realistic (10% a month or more). Earnings there count realized profit after costs only, so they stay at $0 until phase 5 records fills. A change in account value is never used, because it would count deposits as earnings.

**Dollar scoring (built 2026-12-21, `src/lib/agent/dollars.ts`).** Each pick's 5-session score is shown as money: a pretend amount per pick ($100 by default) times its return, minus the round-trip cost estimate (`VALIDATION.costBps`, 20 basis points, not yet checked against real spreads). It reuses `SuggestionScore`; nothing is simulated beyond that, so stops and targets are ignored.

- **Why a pretend amount.** The first design used whole shares bought with the cash above the reserve. That is $0 for every pick while the account holds less than the reserve, and it would mix the size of the account into a measure of the picks.
- **What's compared.** The agent, the strongest trend, the random pick and SPY, all on the same picks: a set counts only when all three recorded picks have a 5-session score, and is shown as waiting until then. Gated and research-mode picks are never pooled.
- **Cycle.** A pick belongs to the billing cycle its 5th session falls in. Agent shows this cycle, all time and the average per pick; Today shows this cycle under the goal, never added to the goal's real earnings.
- **How sure it is.** The number of picks is always shown, labelled with the research check's own thresholds (10 picks from 10 days, and 40 from 20). The dollars don't count toward that check's verdict.
- **The amount** ($1 to $10,000, Settings > Dollar scoring) is kept in a browser cookie per port, not the database, because it's only a display choice. A test fails if anything outside the three pages imports it or the dollar view, so it can't reach the checklist.

**Real tracking (phase 5).** The goal panel switches to realized P/L net of fees and AI cost from component 10, with breakdowns by billing cycle, prompt version, and rule-set version.

**Champion and challenger.** The model doesn't learn between runs, so improvement comes from versioned changes tested on data:

1. Once a month, a read-only review run reads the scores and proposes at most one change: a prompt edit or one screen-rule parameter, written as a new version with its pass criterion stated first (see Research).
2. The challenger runs in shadow on the same candidates and schedule slots. Its picks are scored like the champion's but never reach the inbox or the executor.
3. It's promoted only with your approval, after a minimum number of scored picks, and only if it beats the champion and both baselines by a set margin on a paired comparison with a confidence bound. Rule changes are backtested on the in-sample period only; the holdout is looked at once, at promotion.

**Guards.** The loop can never change risk limits, the checklist, the cash reserve, its own budget, or its tools. Shadow runs count against the same monthly agent budget. Only a few variants may be tried per quarter, because each extra variant raises the odds of a lucky winner. The values are open question 13.

## Research

The research that matters is whether the system works, so it is run like experiments, not tinkering.

- **Hypothesis first.** Before an experiment runs, its pass criterion is written down, for example "rule set v2 beats v1 on the holdout by at least X, or it is dropped". Writing it first stops a pattern being found in noise. [docs/research/TEMPLATE.md](docs/research/TEMPLATE.md) is the form: the question, data, method and pass mark, committed and pushed before the data is fetched, so the commit date proves the order.
- **Research log.** One short note per question in `docs/research/`: the question, sources, what was tried, the result, and the decision. Decisions also get a line in this document.
- **Repeatable.** Every result carries its rule-set or prompt version (see `docs/VERSIONING.md`), and replay can rerun any past day, so any number can be reproduced.

| When | Research |
|---|---|
| Phase 1 | Robinhood MCP probe (`npm run probe:robinhood`): lists the server's tools and makes read-only calls; orders are blocked. Robinhood's documentation already filled in the tool inventory and answered questions 2 and 3; the probe answered question 1 (five years of daily bars) and recorded the response shapes the provider mapping is built on. |
| Before phase 3 | Validation method: cost estimate, holdout cutoff, Wilson gate minimum |
| During phase 3 | Rule-set experiments, each with its criterion written first |
| During phase 4 | Agent against the baseline picks |
| Before phase 5 | Starting risk limits, based on how often backtest trades hit their stops and how deep the drawdowns ran |

## Security

Dawn is local-only and unsigned. "Local" does not mean "safe": any program on the machine, and any web page open in your browser, can try to reach a localhost server. The threats this section designs against, in order of likelihood:

1. A malicious web page sending requests to `127.0.0.1` (cross-site requests, DNS rebinding) to approve an order or raise a limit.
2. A compromised npm package or MCP server.
3. Prompt injection through text the agent reads.
4. Someone or something on the machine reading financial data or tokens.
5. A tampered build, since there is no signature to check.

### Local server

- Listens on `127.0.0.1` only, never `0.0.0.0`.
- Rejects any request whose `Host` header isn't `127.0.0.1`, `localhost`, or `[::1]` (any port), which defeats DNS rebinding.
- Every state-changing request (POST and the other unsafe methods, which covers every Server Action: approve, reject, limits, kill switch, watchlist) requires:
  - an `Origin` header matching the `Host`, and `Sec-Fetch-Site: same-origin` when the browser sends it;
  - a random session token generated at startup and held only by the app's own UI. In the browser it's an HttpOnly, SameSite=Strict cookie named by port (`dawn_session_<port>`), set on page loads; in Electron it will come through the preload bridge, never in a URL.
- `src/proxy.ts` applies these checks (rules in `src/lib/security/request-check.ts`, with tests), and every Server Action checks the session again itself and validates its input with zod, because Server Actions are public endpoints.
- No CORS headers are ever sent, so other origins can't read responses. Pages can't be framed (`X-Frame-Options: DENY`, `frame-ancestors 'none'`), and the referrer stays same-origin. Not `no-referrer`: that makes browsers send `Origin: null` on POSTs, which would fail the origin check.

### Approvals and limits

- Approving an entry, raising any risk limit, turning auto-trading on, and turning the kill switch off require a local PIN of 6 to 12 digits.
- **Where the PIN is stored (built 2026-12-21).** Until the phase 6 app, the PIN is a salted scrypt hash in Dawn's database (`PinCredential`, `src/lib/security/pin.ts`): Node's own `crypto.scrypt`, a random 16-byte salt, and the cost stored with each hash so it can be raised later. Checking compares in constant time. Five wrong tries lock it for 15 minutes, counted with an atomic increment so simultaneous tries can't slip past; a PIN in the wrong format isn't counted. Setting, changing, resetting, wrong tries and locks are logged in `SecurityEvent`; the PIN is never stored, logged or returned. Changing it needs the current PIN. A forgotten PIN is cleared only from a terminal on this computer, with `npm run pin:reset -- --yes`. The phase 6 app moves the hash to the OS credential store. The honest limit: anyone who can read the database file can guess a 6-digit PIN offline in minutes. The PIN stops someone using the open dashboard and makes a riskier change deliberate; the `.env` ceilings below are what hold against tampering with files.
- Raising a limit or turning auto-trading on takes effect at the next regular-session open, not immediately. Lowering a limit, turning auto-trading off, or turning the kill switch on is immediate and needs no PIN. Making things safer is never slower than making them riskier.
- **Which way is riskier.** For every limit, raising it is riskier, except two: a lower minimum reward-to-risk and a shorter earnings blackout each let more trades through, so lowering them is riskier. For the same-day stop multiple, raising it is riskier: Dawn holds a bigger loss on the day of purchase before selling (the day-trade budget limits how often that can happen).
- **How an edit is applied (built 2026-12-21, `limit-edits.ts`).** Settings > Risk limits shows every limit in the units you'd say it in (dollars, percent, days), with its default, its use now where Dawn can measure it, and any pending change. A save sorts each changed limit into safer (in effect at once) or riskier (in effect at 9:30 AM ET on the next trading day, skipping weekends and market holidays). Any riskier change makes the whole save need the PIN. A new value for a limit with a pending change replaces it. The whole set is checked twice, as it stands now and once the pending changes apply, so no save can leave a combination the rules don't allow; cancelling a pending change is checked the same way, since two raises can depend on each other. Every pending change applies at the same open, so those two checks cover every moment. A pending change can be cancelled with no PIN. The inbox dry run uses the limits in force, never pending ones.
- **Hard ceilings** sit above every limit in the app: a maximum order value and a maximum total order value per 24 hours (`DAWN_MAX_ORDER_USD`, `DAWN_MAX_DAILY_ORDER_USD`), read once from `.env` when the app and worker start. While either is unset, no entry is approved. No setting, PIN or request can go above them; raising one means editing `.env` and restarting. They hold even if the app's own pages or database are tampered with.
- The approval, risk-event, and limit-change tables are append-only, and each row stores a hash of the previous row. A startup check verifies the chain, so after-the-fact edits to the audit trail are detectable. The hash chain comes with the audit log, later in phase 5; until then rows are only appended, `RiskLimitChange` rows can only be marked cancelled, and `Approval` rows only withdrawn.

### Secrets and data at rest

- No secret is stored in plaintext by Dawn. From phase 6, the PIN hash and any token the app itself holds go in the OS credential store (Electron `safeStorage`, which uses Windows DPAPI); until then the PIN hash is in the database (see Approvals and limits). `.env` holds configuration only, never credentials.
- Robinhood and Claude credentials both stay with the Claude CLI. Dawn never sees either.
- The database and its backups contain your full trading history. They must live on a disk with full-disk encryption (BitLocker or Windows Device encryption) turned on. That is the owner's step, since it needs admin; without admin, the shell property `System.Volume.BitLockerProtection` on the drive reads 1 once it's on. Disk encryption also protects the Claude CLI's saved Robinhood and Claude sign-ins. It doesn't help against malware running while you're signed in. Any copy that leaves the machine is encrypted first.
- Logs never contain tokens, PINs, or account numbers; the logger redacts known secret fields.

### Electron (phase 6)

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` for every window.
- A strict Content Security Policy: no remote scripts, no `eval`, connections only to the local server. The one inline script, which applies the saved theme before first paint, is allowed by its SHA-256 hash (it never changes at runtime) or a per-request nonce; `'unsafe-inline'` is never used.
- Navigation and `window.open` to anything other than the app's own origin are blocked.
- The preload bridge exposes a small set of named functions and validates every argument with zod.
- Electron fuses: `RunAsNode` and `NODE_OPTIONS` support off, ASAR integrity on, load app only from ASAR.
- No auto-updater. Updating means pulling the repo and rebuilding.

**Background footprint.** Dawn is meant to run all day, so the exe keeps its idle cost to the worker plus Electron's main process:

- Closing the window destroys it rather than hiding it, so its renderer and GPU processes, the heaviest part of Electron, exit; Dawn stays in the tray.
- The worker is bundled to plain JavaScript with esbuild at build time (no tsx at runtime) and runs in an Electron `utilityProcess` at below-normal priority, which works with the `RunAsNode` fuse off.
- The Next.js production server (never dev) starts when the window opens and stops a few minutes after it closes. Measured on the demo database on 2026-12-18: the production server holds about 140 MB and no idle CPU after a few page loads; the dev server about 800 MB across three processes.
- Everything that runs Claude is unchanged by packaging: the CLI runs, their cadence and their flags.

**Keeping the worker running in the exe** (decided 2026-12-19). The exe takes over from `npm run worker:task` and `scripts/worker-service.ps1`, with the same rules, so packaging doesn't lose the watchdog:

- **Start at sign-in:** a "Start Dawn when I sign in" switch in Settings, off by default, using Electron's own login-item setting (`app.setLoginItemSettings`), not a scheduled task. Dawn starts in the tray, without a window.
- **Restart after a crash:** the main process supervises the worker's `utilityProcess`. A clean exit (quit from the tray, or a second copy finding one already running) isn't restarted. A crash is restarted 1, 2, 4, 8, then 15 minutes apart; after 10 crashes in a row it stops trying, shows a tray notification, and Today's Worker line says so. A run of over an hour resets the count.
- **Clean stop:** quitting from the tray asks the worker to stop between jobs, so its heartbeat records a clean stop and Today shows "Stopped", not "stopped responding".
- **Heartbeat unchanged:** Today keeps the Worker line, every page keeps the notice, and the tray adds a notification when the worker stops responding or a job looks stuck. The main process takes over the rules of `scripts/worker-check.ps1`: at most 3 more starts a day once it has given up, never one you stopped, and one alert per outage.
- **One worker at a time:** the existing lock file still applies. Before first using the exe, remove the scheduled tasks with `npm run worker:task -- -Remove`; the exe's first run checks for tasks named "Dawn worker" and "Dawn worker check" and asks you to remove them if they're there. If both ever run, the second worker exits quietly.
- **Still manual, on purpose:** BitLocker, the admin-only managed lock and the Robinhood sign-in through the Claude CLI change Windows or security settings, so Dawn never does them itself. Developer commands (`audit:all`, tests, git hooks) stay commands. Research fetches that touch Robinhood start only when you start them; `npm run refresh` can become a "Refresh now" button.
- Phase 6 measures the real footprint with the window closed and open and records it in the README.

### Unsigned builds

Signing would prove a binary came from you and wasn't altered. Without it:

- Never download a Dawn binary. Always build from a known commit of your own repo.
- Release tags are signed with your Git SSH key (`git tag -s`), which GitHub shows as "Verified", so a tag proves which commit a build came from.
- The build writes a SHA-256 checksum next to the executable. The app shows its own commit hash and version in the footer.
- Windows SmartScreen will warn on first launch of an unsigned app. That's expected for your own build, and a reason never to click through the same warning for a copy from anywhere else.

### Supply chain

- `npm ci` from the lockfile only. Install scripts run only for packages listed in `package.json` `allowScripts`.
- Dependabot for npm and GitHub Actions (`.github/dependabot.yml`: weekly, minor and patch updates grouped into one pull request); `npm audit --audit-level=high` in CI.
- `package.json` `overrides` moves Prisma's copy of `effect` from 3.20.0 to 3.22.6, which fixes a high-severity ReDoS (GHSA-7589-6fvf-x4pw). It also moves Prisma's copy of `mysql2` from 3.24.4 to 3.25.0, which fixes a high-severity SQL injection bug (GHSA-f763-mv98-7rv9). Dawn uses SQLite and never imports `mysql2`, but `npm audit` would fail CI. Prisma pins both old versions exactly; remove each override once a Prisma release ships its fix.
- GitHub Actions pinned to commit SHAs, not tags.
- The Robinhood MCP is a remote server, so it can't be pinned. The probe lists its tools and flags any that Dawn expects but no longer finds; re-run it after Robinhood announces changes.
- Fewer dependencies is a security feature: indicators and the checklist are hand-written. UI components come from shadcn/ui, which copies each component's source into the repo, so only the components actually used add code, and that code can be read and reviewed.

### Agent

- Text the agent reads is untrusted. It can sway a proposal, but it cannot place an order: the agent has no order tool, every order passes the checklist, and entries need your approval and PIN.
- With auto-trading on, your approval no longer catches a swayed proposal. What remains is the checklist and the tighter auto-trading limits, which is why they exist and why auto-trading switches itself off after losses.
- The agent gets no general web or shell tools, and no Robinhood tools. Its only tools are the four read-only tools of the Dawn tool server, which read Dawn's database.
- Robinhood's MCP can read every account you hold, not only the agentic trading account, including account numbers. Dawn never stores or logs account numbers, the probe redacts them, and banking tools are on no list.
- Bridge runs give the relaying model nothing to decide: the gate allows only the exact planned calls, and Dawn reads raw results from the recorder hook, not the model's text.
- The Robinhood sign-in belongs to the Claude CLI. On Windows it's saved in `%USERPROFILE%\.claude\.credentials.json` as plain JSON, protected only by your user folder's permissions, and it refreshes itself. A program running as you can read it and call Robinhood without Claude, which no Claude setting or hook can stop. So the account's balance, the unknown-order check, revoking fast and disk encryption matter more than any rule inside Claude. `claude mcp remove` deletes the local copy without revoking it; disconnecting the agent in the Robinhood app does revoke it.
- **Managed-settings lock** (optional): `npm run lock:managed` builds an admin-only Claude Code settings file (`C:\Program Files\ClaudeCode\managed-settings.json`) that denies the 40 Robinhood tools Dawn never uses (`LOCKED_TOOLS`: other order types, approval decisions, watchlist, alert, scanner and chart changes, banking reads). Your user deny rules can be edited by any program running as you; this file needs an administrator, and nothing a user, project or command-line flag sets can lift it. It leaves out Dawn's read and equity order tools, so it doesn't change what Dawn can do, and it doesn't protect a stolen sign-in. The probe checks it's current and in effect without your user settings. An invalid file stops every Claude Code session from starting, so the script checks it before you copy it.
- Adding the Robinhood server to the Claude CLI also gives its tools to ordinary Claude chats in that folder. So the server is registered for the Dawn folder only, never user-wide. Only the Claude CLI gets it: other agents don't have these deny rules. Codex can copy Claude Code's servers into its own settings (`~/.codex/config.toml` and the project's `.codex/config.toml`), which happened on 2026-12-19; remove the `robinhood-trading` entry from both if it appears. `.codex/` is git-ignored and the sensitive check blocks it. The Claude user settings (`~/.claude/settings.json`, `permissions.deny`) deny every Robinhood tool that places, cancels, reviews, or exercises orders; changes watchlists, alerts, scans, or charts; or reads banking and credit data. Deny rules beat the bridge's `--allowedTools`, and the bridge only uses `READ_TOOLS`, so ingest is unaffected. The phase 5 executor will run with its own settings sources, as the agent does, instead of lifting the rule for every chat.
- Each bridge run loads only the `robinhood-trading` server, from its own `--mcp-config` with `--strict-mcp-config`, so no plugin or other MCP server starts. It also passes `--disable-slash-commands`, a one-line `--system-prompt` instead of Claude Code's default, `--disallowedTools` for every Robinhood tool Dawn doesn't use (`HIDDEN_TOOLS` in `src/lib/broker/tools.ts`; the probe reports any server tool on no list), and `--max-budget-usd 0.05`. User settings still load, so the deny rules above still apply. A trivial run sends about 965 input tokens instead of about 12,400. `DAWN_BRIDGE_LEAN=false` restores the old arguments, in case the CLI can't find the Robinhood sign-in this way.

### Account

- The trading account is small and separately funded. Its balance is the outermost loss limit. Only you can fund it, in the Robinhood app, and the agent connection can't move money. Fund it only to its target, with no recurring or instant deposits.
- A cash reserve (Settings > Cash reserve, $20 by default) is kept back for the Claude subscription. Today reminds you before the billing day to withdraw it in the Robinhood app; Dawn never moves money. From phase 5, checklist rule 9 keeps orders from spending it. Raising the reserve applies at once. Lowering it will follow the risk-limit rule (PIN, next session), because it frees cash for orders; until phase 5 there are no orders, so both apply at once.
- Turn on Robinhood's two-factor sign-in, and two-factor sign-in on GitHub and on the email used for Claude.
- **Robinhood's trade approvals** (decided 2026-12-19): on until the phase 5 executor goes live, then off. With them on, every order, exits included, waits for a tap in the Robinhood app, and a stop that waits for a human is not a stop. They're all-or-nothing, so they can't be kept for entries alone. What replaces them is in [docs/research/unattended-orders.md](docs/research/unattended-orders.md): the unknown-order check, Robinhood's own push notification for every agent trade, the price collar and throttle, hard ceilings, and the kill switch's automatic triggers. Today shows the setting's current state.
- **Unknown orders.** Each portfolio refresh also reads the account's equity orders. Any order Dawn didn't place shows as a red banner on Today until you mark it seen, and in the worker log. You never trade by hand in this account (confirmed 2026-12-19), so any such order is treated as an incident. It also turns the kill switch on and shows a Windows alert; once auto-trading exists, it turns that off too.
- **If something looks wrong:** first disconnect the agent in the Robinhood app, which works even if this PC is compromised; then run `claude mcp logout robinhood-trading`, which asks Robinhood to revoke the sign-in; change your Robinhood password ("secure your account" signs out every device); check Activity for orders; and reconnect through `/mcp` only once the PC is clean.
- The app runs as a normal user, never as administrator.

### Repository

- Secrets live outside the repo. `.gitignore` covers `.env` and database files from the first commit, and `.env.example` lists variable names with no values.
- `scripts/check-sensitive.mjs` runs before every commit and every push (git hooks in `.githooks/`, turned on by `npm install`) and over the whole history in CI. It blocks env files, databases, the `data/` folder, keys, and transcripts; credentials; your home folder path, a non-noreply git email, and anything listed in the git-ignored `.sensitive-terms`; and real account data from this machine (account identifiers from the probe's saved responses and dollar figures from your snapshots), reporting where without printing the value.
- **Old commits:** a balance changes, so a made-up figure in an old commit can match it later by chance. When it checks history (`--all`, used by CI and `audit:privacy`), a dollar figure is skipped only if Dawn read the account before that commit, and again after it but before the figure first appeared (`firstShownAfter`). Each local database has to show this by itself, a missing date means no skip, and every skip is listed with its commit. The checks at commit and push, GitHub text, and everything that isn't a dollar figure never skip. It can't see a figure the account showed only between two of Dawn's readings.
- **Reading changes:** the check goes by the line counts in Git's own headers, so a file's text can't pass for Git's format and hide a line. If Git's output doesn't match its counts, the check fails instead of passing. Files Git calls binary are read too, UTF-16 text included, and file names are compared exactly as they are, accents included. It can't see inside compressed files or pictures.
- The pre-push hook also runs the typecheck and the full test suite, about 10 to 30 seconds, so a failing test stops at your PC instead of in public CI. CI gets three times the local test time limit (15 seconds against 5), since its machines are about 2 to 3 times slower; a test that starts processes or writes thousands of rows sets its own limit.
- `npm run audit:all` runs the whole audit in one command before each commit, push and PR: quality, then privacy and security in the repo and on this PC. It's read-only and prints to the terminal only.
- gitleaks also runs in CI on every push.
- On GitHub (set 2026-12-16): secret scanning and push protection are on, and Dependabot alerts report vulnerable dependencies. `main` is protected: the `check` and `secrets` CI jobs must pass before a pull request merges, and force pushes and deleting the branch are blocked. Reviews aren't required, since there is one maintainer.
- History was audited by hand on 2026-12-04, through commit 4cbbfe0: no secrets, personal details, or real account data in any commit or tag. Every commit since has passed the pre-commit and pre-push checks, and CI reruns the check over all history on each push.

## Repository layout

```
dawn-trader/
  ARCHITECTURE.md
  README.md
  .env.example
  .gitignore
  package.json
  prisma/
    schema.prisma
    migrations/
  src/
    app/                # Next.js pages and Server Actions
    components/         # React components; shell/ has the header and dock
    proxy.ts            # localhost request checks before every page and action
    lib/
      db.ts             # Prisma client
      dashboard/        # what each screen reads
      security/         # request checks, session token, action guard, PIN
      demo/             # demo seed: made-up symbols through the real ingest
      broker/           # CLI bridge, tool lists, response shapes
      ingest/           # MarketDataProvider, fake provider, ingest jobs
      worker/           # schedule and one worker tick
      backup/           # nightly backups and restore checks
      watchlist.ts      # add and remove watchlist symbols
      indicators/       # SMA, RSI, ATR: pure functions
      screen/           # rule set, score, stops and targets
      backtest/         # no-look-ahead backtest
      agent/            # CLI runner, zod output schema
      checklist/        # entry and exit checklists, limits and their edits
      execution/        # sending, following and cancelling orders; the pretend broker
      splits/           # finding and saving stock splits
      scoring/          # suggestion scoring job, baseline picks
      stats/            # P/L, drawdown, trade stats
      tax/              # lot matching, wash sales, set-aside estimate
      replay/           # rerun a past day from stored data
  worker/               # scheduler process, backups, notifications; the order process
  scripts/              # updater, MCP probe, watchlist, backup, PIN reset, demo seed, changelog and sensitive-content checks
  .githooks/            # pre-commit: the sensitive-content check; pre-push: it again, plus typecheck and tests
  docs/
    VERSIONING.md
    research/           # one note per research question
  mcp-server/           # local read-only MCP tool server
  agent/
    prompts/            # run prompt, versioned
    hooks/              # bridge gate (PreToolUse) and recorder (PostToolUse)
  electron/             # phase 6
  tests/
  .github/workflows/ci.yml
```

## Testing

- **Checklist:** a test for every rule, including boundary values, and that the first failing rule is the one reported. This is the code that most needs to be right.
- **Checklist properties:** property-based tests with fast-check generate thousands of random proposals and account states and assert that no approved order ever breaks a limit: never over the per-order maximum, buying power, concentration, or distinct-symbol count, never leaving cash below the reserve, never fractional, never on a symbol off the allowlist. This is a stronger guarantee than examples alone. The practice is already in use (`tests/properties.test.ts`) for the code that guards money and privacy today: the cash reserve, billing dates, ET time conversion, backtest fills, the sensitive check and the Robinhood deny lists. Each property was checked by planting a bug in the code it guards and confirming the test fails (13 of 13 caught). The checklist's own tests (`tests/checklist.test.ts`) run 5,000 generated entries, about 5% of them approved so every rule is exercised, and caught 19 of 19 planted bugs.
- **Indicators:** known inputs against hand-checked values.
- **Backtest:** the look-ahead test (truncating future bars leaves past signals unchanged), a small synthetic series with a known hit rate, the same-day stop-and-target case, and Wilson lower bounds against published values.
- **Tax:** FIFO lot matching, short and long term at the one-year boundary, and wash sales (inside and just outside the 30-day window, partial quantities), all against hand-worked examples.
- **Replay:** replaying a stored day twice gives identical results, and replay has no path to the executor.
- **Ingest:** a migrated test database per file; idempotent upserts, revised bars, invalid rows skipped with reasons, failed runs recorded; recorded MCP responses as fixtures once the probe has run.
- **CLI bridge:** the gate's decisions (exact match, once only, key order, string-for-number, unlisted tools), and end-to-end runs through a fake `claude` that executes the real hook scripts: an injected order call is blocked, a missing result fails the run, and a result that skipped the gate discards it.
- **Worker schedule:** daylight saving, the refresh window edges, bar cutoffs after the close and the next morning, nightly backups and weekly checks, and retry backoff.
- **Backups:** a backup restores and reads back, a damaged file fails the check, one nightly backup per day, a copy by hand is always new and never replaces another, pruning keeps the newest 30 nightly and 10 manual and nothing else is touched.
- **Watchlist:** symbol validation, adding and removing without losing stored data, the 50-symbol limit, and refusing the research test stocks, on Markets and in the terminal.
- **Agent runner:** fixture CLI outputs covering valid, malformed, empty, and "symbol not a survivor".
- **Executor:** a pretend broker that can fill in steps, refuse, time out, answer wrongly or ignore a cancel. The process is made to die at every database and broker call of a sending and a following pass, then restarted, and random sequences of passes, crashes, stops and refreshes are run: never two orders for one suggestion, none lost, none reopened. The real order process is started on a non-demo database to show it sends nothing.
- **Stock splits:** made-up splits of every kind against crashes, corrected prices and random ones; the process made to die at every call while one is found; and random orders of price moves, crashes and splits: a split alone never sells, and each is saved once.
- **CI:** `tsc`, ESLint, Vitest, the sensitive-content check over all history, and gitleaks on every push.

## Build order

| Phase | Deliverable | Done when | Status |
|---|---|---|---|
| 0. Setup | Private repo, Next.js + Prisma scaffold, `.env.example`, CI skeleton | First push is clean and CI passes | Done, 0.1.0 |
| 1. Market data | MCP probe, ingest, schema, worker, nightly backups, tests | Watchlist bars and portfolio snapshots refresh on schedule, and a backup restores | Done, 0.2.0 |
| 2. Dashboard | Watchlist, chart, portfolio, health panel, first demo seed | You can open it each morning and trust the numbers | Built and released in 0.3.0. Not yet run on real data: the live database is empty until the worker runs, and a few mornings of real numbers are the last check |
| 3. Screen and backtest | Indicators, rule set, backtest gate with costs and holdout, screener view, replay | Every watchlist symbol shows a score, a hit-rate range, and why it passed or failed | Released in 0.4.0. Automated tests and manual demo checks pass, including run-selection fixes; real-data research and rule adoption remain pending |
| 4. Agent, suggestions only | Runner, tool server, inbox, scoring, baseline picks, cost limit | Suggestions accumulate with scores next to the baselines; nothing can execute | Released in 0.5.0. Synthetic tests and demo fixtures pass; the first live-model run and a real-data track record are pending, and the strict validation gate is expected to block most symbols. 0.5.1 adds the unknown-order check and trade approvals reading (see Security > Account), the cash reserve and goal panel, the research list and the pre-registered `trend-v1` cross-check (no edge shown), the worker watchdog, and the development practices (`audit:all`, tests before push, pre-registration, property tests). The first live run (2026-12-21) was skipped because no stock passed the gate; research mode (off by default, pre-registered) lets the agent pick from screen-passed stocks, scored apart, so a track record can start |
| 4b. Earnings scoring | Cycle goal on Today (done), dollar scoring of picks (done), champion and challenger loop (see "Earnings scoring and self-improvement") | Picks show dollar results next to the baselines, and a challenger can be shadowed and promoted with your approval | Goal panel and dollar scoring built; the rest waits for open question 5 |
| 5. Live with guardrails | Checklist with property tests, approvals, executor, exit monitor, kill switch, notifications, P/L stats, then auto-trading | One small approved entry and its exit go end to end and show on the chart and in the stats; auto-trading comes last in the phase, off by default | Started: the checklist and its starting limits are built and tested, including the earnings-date rule and the weekday earnings calendar fetch, and the day-trade rules (a budget on buys, and no ordinary sale on the day of purchase), and the inbox shows a dry run of it on each agent suggestion. The limits are editable in Settings > Risk limits, with a PIN for riskier changes and a next-open delay. The kill switch stops the agent and turns itself on for an order Dawn didn't place, and the worker shows Windows alerts (2026-12-21). Approvals with a PIN are built, along with practice answers for research-mode picks. Sending an approved buy, following it and cancelling it are built and tested against a pretend broker (2026-12-22); nothing can send a real order. So is selling at a stop or target, with "Halt everything" to stop it. A test of how long to hold a stock found that neither holding nor swapping beat selling after 20 days (2026-12-22). That sale is back, and stock splits are handled (2026-12-23). Each buy gets a stop held at the broker, still the pretend one (2026-12-25). The code for Robinhood's order tools is built and tested against made-up answers, and connected to nothing (2026-12-25). Next are a rehearsal on a real split and one small supervised order. Live use waits for a few weeks of phase 4 scores and a rule set that passes validation |
| 6. Polish | Electron shell, tax view, finished demo mode, README, screenshots or demo video, full CI | Ready to show in an interview | Not started |

Phase 5 does not start until the checklist tests pass and a few weeks of phase 4 scores exist.

## MCP tool inventory

From Robinhood's agentic trading documentation, 2026-12-04; the probe checks it against the live server. Tool names in the CLI are `mcp__robinhood-trading__<tool>`. The lists Dawn enforces are in `src/lib/broker/tools.ts`.

| Tool | Read or write | Used by |
|---|---|---|
| `get_accounts`, `get_portfolio`, `get_equity_positions` | read | ingest |
| `get_equity_quotes` (up to 20 symbols), `get_equity_historicals` | read | ingest, agent |
| `get_equity_tradability`, `get_equity_orders` | read | checklist, executor status polling, the unknown-order check |
| `get_trade_approval_setting` | read | ingest (shown on Today) |
| `get_earnings_calendar` | read | ingest, weekday mornings (checklist rule 5, and results for the Screener); `npm run earnings` |
| `get_trade_approvals` | read | executor, phase 5 (orders Robinhood holds for approval) |
| `get_index_quotes`, `get_index_historicals` | read | stats (SPY benchmark) |
| `review_equity_order` | read (simulates an order) | executor, before each order |
| `place_equity_order`, `cancel_equity_order` | write (orders) | executor only, phase 5 |
| Fundamentals, financials, `get_earnings_results`, analyst ratings, SEC filings | read | candidates for the agent; not on any list yet |
| `get_equity_tax_lots`, `get_realized_pnl`, `get_pnl_trade_history` | read | candidates for the tax check; not on any list yet |
| Options, crypto, advanced orders, watchlist and alert changes, scanner, deciding trade approvals | read and write | not used; the writes are denied in your Claude settings and by the optional managed-settings lock |
| Banking (`get_bank_accounts`, card and banking transactions) | read | never used |

Order types: market (share or dollar amounts), limit, stop limit, and stop market, for long equities. Robinhood's own "Trade approvals" setting for the MCP account is off by default and all-or-nothing; Dawn's approvals don't depend on it. See Security > Account for when it's on.

## Open questions

1. ~~How much daily history does `get_equity_historicals` return?~~ Five years, enough for the backtest gate. No separate market data API needed.
2. ~~Can a non-Claude MCP client authenticate to the Robinhood MCP?~~ Settled: everything goes through the Claude CLI (see "Broker access"). The server does offer standard MCP OAuth with dynamic client registration, if that's ever needed.
3. ~~Does the Robinhood MCP support broker-side stop orders?~~ Yes: stop market and stop limit orders. Each entry gets one: a stop market order, built with the pretend broker on 2026-12-25. It can last past today (`gtc`), and Dawn's code for it always asks for that. Still unknown: what happens to one on a normal split (see "Before a real order").
4. Does the Robinhood MCP report all account activity? Orders, tax lots, and realized P/L have tools; dividends, deposits, and fees appear only in banking tools, which Dawn doesn't use. Reconciliation will likely need Robinhood's CSV export for those. Orders are settled: `get_equity_orders` lists them newest first, with who placed them (`placed_agent`, `agent_initiated`) and a `next` cursor for older pages (probe, 2026-12-19). The unknown-order check reads only the first page, where new orders always are.
5. Starting rule set, score threshold, Wilson gate minimum, round-trip cost estimate, holdout cutoff, and stop/target ATR multiples. Phase 3 froze first answers as `trend-v1`/`validation-v1` (see the [validation protocol](docs/research/phase-3-validation.md)). Open: the gate needs the Wilson lower bound at 0.50 or more, which with 20 trades means hitting the 3×ATR target about 75% of the time, while break-even against a 2×ATR stop is about 40%. Expect it to block nearly every symbol, so the agent will mostly log "skipped". Loosening it needs a new validation version and a new unseen period, not an edit to `validation-v1`. The first real-data run (2026-12-19) confirmed it: every symbol fails, partly because one symbol makes only about 10 test trades a year, short of the 20 minimum, and pooled across symbols `trend-v1` shows no demonstrated edge. A draft `validation-v2` ([protocol](docs/research/validation-v2.md)) gates the rule set on all symbols' trades pooled, on mean net return after costs instead of the hit rate, measured forward from its freeze date. Not frozen yet: the minimums, benchmark condition and freeze date are still to be decided. Before that, `trend-v1` is checked unchanged on `universe-v1`, 50 large US stocks Dawn had never examined, with a verdict rule fixed in advance ([cross-check](docs/research/trend-v1-cross-check.md)). Result, 2026-12-19: no edge shown. Over 2,425 trades the mean was +0.20% per trade (95% −0.18% to +0.58%), below random entries with the same exits (+0.38% at their 95th percentile) and 0.20% behind SPY. `trend-v1` isn't a candidate for the forward test; the next rule set is designed on the learn half only. Decided 2026-12-19: rule research pauses until the agent has one to two weeks of scored suggestions. Resumed 2026-12-21 by the user's choice, without waiting for them: six fixed candidates for `trend-v2` are measured once on the learn group of `universe-v2` (150 stocks: `universe-v1` plus the next 100 by size, 75 learn and 75 test), and at most one goes on to a single check on the test group ([design](docs/research/trend-v2-design.md)). A rule is compared with its own signals moved to other dates, because evenly spread random entries let useless rules pass on made-up prices. Result, 2026-12-21: none qualifies. All six made money, but none beat SPY over the same days, so the design is closed, the test group stays unused, and there is still no rule set for a forward test.
6. ~~How often should the agent run, and what monthly Claude budget is acceptable?~~ Phase 4 defaults: weekday 08:30 and 12:30 ET slots, $10 a month and $0.50 a run, off until `DAWN_AGENT_ENABLED` is set. Revisit once there's a real track record.
7. Which symbols and hours does Robinhood's extended and overnight trading cover through the MCP, and are stop orders accepted outside regular hours? Robinhood's help page says stops only work during market hours, so Dawn counts on nothing outside them, and every order it writes says regular hours.
8. Auto-trading defaults: its maximum order value and entries per day, the track record it needs, and how many losses in a row switch it off.
9. ~~Starting values for the risk limits.~~ Agreed 2026-12-19, editable later (`src/lib/checklist/limits.ts`): risk per trade 1% of equity; $100 per order; 25% of equity in one symbol; 50% in one stock theme (added 2026-12-29); 3 distinct symbols; realized loss 3% a day; 4 orders a day and 2 in 10 minutes; an unfilled buy cancelled after 10 minutes (added 2026-12-22); a 1% price collar; quotes under 15 seconds old; spreads under 0.5% (0.25% outside regular hours); reward-to-risk at least 1.25; auto-trading $50 per order and 1 entry a day. Suggested `.env` ceilings: $100 per order and $300 a day. The cash reserve already has one ($20, set in Settings).
10. ~~When does a day's daily bar appear in `get_equity_historicals`?~~ Not by 7 PM ET the same day. Bars now refresh again at 8 AM ET the next morning. Worth confirming over the first week that the morning run always has it.
11. The first real position: check its fields against the parser, which was written from Robinhood's guide text because the probe's account held nothing.
12. Market hours and holidays: regular hours, holidays and early closes now come from the NYSE's published dates through 2028 (`src/lib/market-calendar.ts`, 2026-12-21). Today's health panel says when fewer than 60 days of dates are left, and a surprise closure has to be added by hand. Still open: the extended and overnight sessions, and phase 5 orders, should use the broker's own session times once there's a tool for them.
13. Champion and challenger: how long a challenger shadows, how many scored picks it needs, the promotion margin, and how many variants may be tried per quarter.
14. Electron or Tauri for the phase 6 shell, decided by measured footprint with the window closed and open. Tauri uses Windows' built-in WebView2 instead of bundling Chromium, but the Next.js server and the worker would still run on Node beside it. Rewriting Dawn's logic in another language is out of scope: the costs that dominate are the Claude CLI runs, which no language change affects.
