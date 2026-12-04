# Dawn Architecture

Status: draft for the from-scratch rebuild. Last updated 2026-12-04.

Dawn is a personal stock dashboard with an LLM agent that can spend real money in a small, separately funded Robinhood account. The central design question is where decision authority sits, and the answer is: **in code, not in the model.** Entries and exits are decided by a deterministic checklist. The agent screens nothing, sizes nothing, and can only propose; an order goes out only after the checklist approves it (and, for entries, after you do).

The agent engine is the Claude CLI running headless. The Robinhood MCP server, Robinhood's official agentic interface, is the only path to the brokerage.

## Goals

- Show watchlist, price charts, and portfolio in one local dashboard.
- Gate every entry on evidence, not model confidence: a quant score computed before any model sees the data, and a backtest of the same rules.
- Let the agent propose entries with written reasoning, and log every proposal.
- Decide every order with a deterministic checklist that returns either an approved order or the first rule that failed.
- Make any run auditable after the fact: every screened symbol, the rule that passed it over, every proposal, every check.
- Be rebuildable: everything lives in a public Git repo, secrets never do.

## Non-goals

- Paper trading. Suggestion scoring judges the agent against real prices instead.
- Letting the model decide sizing, stops, targets, or whether an order is allowed.
- Multi-user, cloud hosting, or high-frequency anything. This runs on one machine.
- Code signing and distributing installers. The app is built from source and run locally; see Security for what replaces the guarantees signing would give.

## Changes from the original build

| Original | Rebuild | Why |
|---|---|---|
| Checklist approval was enough to execute | Entries also need your approval; exits stay automatic | Extra check while trust is built; a stop that waits for a human is not a stop |
| Paper-trading mode | Removed | Suggestion scoring covers judging the agent |
| Electron from the start | Local web app first, Electron in the polish phase | Something visible sooner, less packaging early |

## Stack

Decided 2026-12-04, matching the original build.

| Area | Choice |
|---|---|
| Language | TypeScript throughout |
| App | Next.js (App Router): React UI plus API route handlers |
| Database | SQLite via Prisma, WAL mode |
| Background jobs | Separate Node worker process (`worker/`) sharing the Prisma client |
| UI components | shadcn/ui on Radix primitives (component source copied into `src/components/ui`), colored by the Dawn theme tokens |
| Tables | TanStack Table, added in phase 2 for the screener, inbox, and stats |
| Charts | TradingView Lightweight Charts; Recharts only if the stats page needs chart types it lacks |
| Validation | zod (agent output, API inputs) |
| Tests | Vitest |
| Agent engine | Claude CLI, headless |
| MCP | `@modelcontextprotocol/sdk` for the local tool server and the brokerage client |
| Desktop shell | Electron, phase 6 |

Still to confirm:

| Area | Working assumption | Changes if |
|---|---|---|
| Price history | Robinhood MCP, behind a provider interface | It lacks enough daily history for the backtest gate |
| Robinhood MCP tool names | Not listed here | Fill in "MCP tool inventory" from the server's real tool list |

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
    INGEST -->|read tools| RH[Robinhood MCP]
    RUNNER -->|spawns| CLI[Claude CLI<br/>headless]
    CLI -->|read tools only| RH
    CLI -->|read-only queries| LOCAL[Dawn MCP<br/>tool server]
    LOCAL --> DB
    API --> CHECK[Checklist]
    EXITS --> CHECK
    CHECK -->|approved order only| EXEC[Order executor]
    EXEC -->|order tool, exact params| RH
```

The model sits on one side of the diagram and order placement on the other, with only the checklist between them. The agent process never holds an order tool.

## Pipeline

Each run moves symbols through stages that only narrow the set. Every symbol that drops out records the stage and rule that dropped it.

1. **Ingest:** quotes, daily bars, positions, balances.
2. **Quant screen:** indicators and a score per symbol, computed before any model sees the data.
3. **Backtest gate:** the same rules replayed over history; the symbol needs a minimum hit rate over at least 20 samples.
4. **Agent:** reads the survivors, proposes zero or more entries with a thesis.
5. **Checklist:** decides each proposal; returns an order or the first failed rule.
6. **Approval:** you approve or reject each approved entry.
7. **Execution:** the executor submits exactly the checked order, then the exit monitor watches it.

## Components

### 1. Data ingest

Pulls quotes, daily bars, positions, and account balances on a schedule and writes them to SQLite. No LLM involved.

- Talks to the Robinhood MCP as an MCP client, calling read tools only.
- Sits behind a `MarketDataProvider` interface so a plain market data API can back it up for price history.
- Idempotent upserts keyed on `(symbol, ts, interval)` so reruns never duplicate bars.

### 2. Quant screen

Pure functions over bars. No I/O, no model.

- **Indicators** (`src/lib/indicators/`): SMA, RSI, ATR, average volume, and whatever else the rule set needs. Each takes bars up to a point in time and nothing after it.
- **Rule set:** a list of named rules, for example "close above 50-day SMA", "RSI between 40 and 70", "volume above 20-day average". Each passes or fails; the score is the weighted sum. The rule set has a version string stored with every result, so live screening and backtests can be matched.
- **Stops and targets:** computed here from ATR (for example, stop at entry minus 2×ATR, target at entry plus 3×ATR). The backtest uses the same formula, so its hit rate measures what would actually be traded. The agent cannot change them.
- **Output:** one `ScreenResult` per symbol per run, with score, indicator values, and either "passed" or the first rule that failed.

### 3. Backtest gate

Replays the rule set over each symbol's history to ask: when these rules fired before, how often did price reach the target before the stop?

- **No look-ahead, by construction:** the signal at day *t* is computed from `bars.slice(0, t + 1)` only. The outcome is then read from later bars. A test truncates the future and asserts the signals don't change.
- **Gate:** a symbol passes only with at least 20 historical signals and a hit rate at or above the minimum (a setting).
- **Honest labeling:** this is an in-sample test of rules chosen while looking at the same history, so it is optimistic and not predictive. The dashboard says so next to every backtest number. Suggestion scoring (below) is the out-of-sample check.
- Results are cached per `(symbol, ruleSetVersion)` and recomputed nightly.

### 4. Agent runner

Spawns the Claude CLI in headless mode on a schedule (for example, once before market open and once midday) or on demand from the UI.

```
claude -p "<run prompt>" \
  --output-format json \
  --mcp-config agent/mcp.suggest.json \
  --allowedTools "<read-only Robinhood tools>,mcp__dawn__*" \
  --max-turns 25
```

- **Only sees survivors.** The prompt and the Dawn tool server expose the symbols that passed the screen and the backtest gate, with their scores, stops, and targets.
- **Read-only by construction.** The allowlist names only read tools, and order tools are also listed under `permissions.deny` in `agent/.claude/settings.json`, so a prompt mistake cannot grant them.
- **Narrow output.** The final JSON block must match the zod schema in `src/lib/agent/schema.ts`: symbol (must be a survivor), thesis, risks, and a confidence value. Confidence is logged for later analysis and never used to gate anything. Quantity, limit price, stop, and target come from code, not from this output.
- **Invalid output** is logged as a failed run and nothing from it is applied.
- **Full audit trail.** The raw CLI JSON result, including session id and cost, is stored with each run.

### 5. Dawn MCP tool server

A small local MCP server (`mcp-server/`) giving the agent read-only queries over SQLite: price history, screen results, backtest results, past suggestions and how they scored, current positions and limits. It opens the database read-only, so it has no way to write.

### 6. Checklist

The only component that can approve an order. Pure function: it takes the proposal plus fresh state (quote, account equity, positions, limits, today's activity) and returns either `{ ok: true, order }` or `{ ok: false, rule, detail }` for the first rule that failed. It runs when a proposal arrives (so the inbox shows the result) and again immediately before submission, with freshly fetched state.

**Entry rules, in order:**

1. Kill switch is off.
2. Market is open.
3. Symbol is on the allowlist.
4. Symbol passed this run's screen and the backtest gate.
5. Quote is fresh (age under a set number of seconds).
6. Stop and target re-verified against that quote: stop not already breached, reward-to-risk at or above the minimum.
7. Size computed against real account equity fetched now: risk per trade as a share of equity, divided by the distance to the stop, rounded down to whole shares, at least 1.
8. Order value within the per-order maximum and buying power.
9. Concentration: the position after fill stays under the maximum share of equity.
10. Open positions under the maximum.
11. Daily realized loss and order count under their limits.
12. Your approval exists and has not expired.

**Exit rules:** position is held, quantity does not exceed what is held, a fresh quote confirms the stop or target was crossed, and no exit order for it is already open.

A failed rule blocks the order and is written to `RiskEvent`. There is no override path in code; changing a limit is done in the risk panel and is itself logged.

### 7. Order executor

Takes a checklist-approved order and submits exactly that.

- **Preferred:** a deterministic MCP client call to the Robinhood order tool with the approved parameters. No LLM in the execution path.
- **Fallback, if the MCP's auth only works through the Claude CLI:** a separate CLI invocation with `agent/mcp.execute.json`, an allowlist of the single order tool, and a `PreToolUse` hook that compares the tool input with the approved row in SQLite and rejects any mismatch.
- Limit orders only. Entries use the checked limit price; exits use a marketable limit just through the bid so a falling stock still fills.
- Every submission carries an idempotency key derived from the suggestion id; the executor refuses a second submit.
- After submission it polls order status until filled, cancelled, or rejected, writing each transition.

### 8. Exit monitor

Runs in the worker during market hours, every minute or so. For each open position it fetches a fresh quote, checks it against the stored stop and target, and sends an exit through the exit checklist and executor. Exits do not wait for your approval.

Because it runs locally, it only protects positions while the machine is on. If the Robinhood MCP supports broker-side stop orders, place one with each entry as well, so protection does not depend on this process (see open questions).

### 9. Dashboard

- **Watchlist:** symbols, last price, day change, latest score.
- **Chart:** candles with selectable interval, stop and target lines, markers where suggestions and fills happened.
- **Portfolio:** positions, cost basis, unrealized P/L, account value over time.
- **Screener:** every screened symbol for a run with its score, indicator values, backtest hit rate and sample count (labeled in-sample), and the exact rule that passed it over.
- **Suggestions inbox:** each proposal with thesis, risks, the computed order, and the checklist result. Approve shows the exact order and asks for a second confirm.
- **Agent log:** runs, cost, failures.
- **Risk panel:** limits, today's usage against them, the log of limit changes, and the kill switch. The kill switch stops agent runs and new entries; exits keep running so open positions stay protected. A separate "halt everything" also stops exits.

## Data model

Prisma models, in `prisma/schema.prisma`.

| Model | Key fields |
|---|---|
| `Symbol` | `symbol`, `name`, `onWatchlist` |
| `Bar` | `symbol`, `ts`, `interval`, `open`, `high`, `low`, `close`, `volume` |
| `Quote` | `symbol`, `ts`, `last`, `bid`, `ask` |
| `PortfolioSnapshot` | `ts`, `accountValue`, `cash`, `buyingPower` |
| `Position` | `snapshotTs`, `symbol`, `quantity`, `avgCost`, `marketValue` |
| `ScreenRun` | `id`, `ts`, `ruleSetVersion` |
| `ScreenResult` | `screenRunId`, `symbol`, `score`, `indicators` (JSON), `passed`, `failedRule`, `stop`, `target` |
| `BacktestResult` | `symbol`, `ruleSetVersion`, `samples`, `hits`, `hitRate`, `computedAt` |
| `AgentRun` | `id`, `screenRunId`, `startedAt`, `finishedAt`, `status`, `sessionId`, `costUsd`, `rawResult` |
| `Suggestion` | `id`, `agentRunId`, `symbol`, `thesis`, `risks`, `confidence`, `status`, `priceAtSuggestion`, `quantity`, `limitPrice`, `stop`, `target`, `checkResult` |
| `Approval` | `suggestionId`, `decision`, `decidedAt`, `note` |
| `Order` | `id`, `suggestionId`, `kind` (entry/exit), `idempotencyKey`, `brokerOrderId`, `status`, `submittedAt`, `filledQty`, `avgFillPrice` |
| `RiskLimit` | `key`, `value`, `updatedAt` |
| `RiskEvent` | `ts`, `suggestionId`, `rule`, `detail` |
| `SuggestionScore` | `suggestionId`, `horizonDays`, `returnPct`, `benchmarkReturnPct` |

Suggestion status moves one way: `proposed` → `checked` or `blocked` → `approved`, `rejected`, or `expired` → `submitted` → `filled`, `cancelled`, or `failed`. Unanswered suggestions expire after a set window so a stale price is never executed.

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

## Security

Dawn is local-only and unsigned. "Local" does not mean "safe": any program on the machine, and any web page open in your browser, can try to reach a localhost server. The threats this section designs against, in order of likelihood:

1. A malicious web page sending requests to `127.0.0.1` (cross-site requests, DNS rebinding) to approve an order or raise a limit.
2. A compromised npm package or MCP server.
3. Prompt injection through text the agent reads.
4. Someone or something on the machine reading financial data or tokens.
5. A tampered build, since there is no signature to check.

### Local server

- Listens on `127.0.0.1` only, never `0.0.0.0`.
- Rejects any request whose `Host` header isn't `127.0.0.1:<port>` or `localhost:<port>`, which defeats DNS rebinding.
- Every state-changing route (approve, reject, limits, kill switch, watchlist) requires:
  - an `Origin` header matching the app's own origin;
  - a random session token generated at startup and held only by the app's own UI (in Electron, passed through the preload bridge, never in a URL).
- No CORS headers are ever sent, so other origins can't read responses.

### Approvals and limits

- Approving an entry, raising any risk limit, and turning the kill switch off require a local PIN, stored as a salted hash (argon2id) in the OS credential store.
- Raising a limit takes effect at the next market session, not immediately. Lowering a limit, or turning the kill switch on, is immediate and needs no PIN. Making things safer is never slower than making them riskier.
- The approval, risk-event, and limit-change tables are append-only, and each row stores a hash of the previous row. A startup check verifies the chain, so after-the-fact edits to the audit trail are detectable.

### Secrets and data at rest

- No secret is stored in plaintext by Dawn. The PIN hash and any token the app itself holds go in the OS credential store (Electron `safeStorage`, which uses Windows DPAPI). `.env` holds configuration only, never credentials.
- Robinhood credentials stay with the MCP server's own auth flow; Claude credentials stay with the Claude CLI. Dawn never sees either.
- The database and its backups contain your full trading history. They live on a disk with full-disk encryption (BitLocker) turned on. Any copy that leaves the machine is encrypted first.
- Logs never contain tokens, PINs, or account numbers; the logger redacts known secret fields.

### Electron (phase 6)

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` for every window.
- A strict Content Security Policy: no remote scripts, no `eval`, connections only to the local server.
- Navigation and `window.open` to anything other than the app's own origin are blocked.
- The preload bridge exposes a small set of named functions and validates every argument with zod.
- Electron fuses: `RunAsNode` and `NODE_OPTIONS` support off, ASAR integrity on, load app only from ASAR.
- No auto-updater. Updating means pulling the repo and rebuilding.

### Unsigned builds

Signing would prove a binary came from you and wasn't altered. Without it:

- Never download a Dawn binary. Always build from a known commit of your own repo.
- Release tags are signed with your Git SSH key (`git tag -s`), which GitHub shows as "Verified", so a tag proves which commit a build came from.
- The build writes a SHA-256 checksum next to the executable. The app shows its own commit hash and version in the footer.
- Windows SmartScreen will warn on first launch of an unsigned app. That's expected for your own build, and a reason never to click through the same warning for a copy from anywhere else.

### Supply chain

- `npm ci` from the lockfile only. Install scripts run only for packages listed in `package.json` `allowScripts`.
- Dependabot for npm and GitHub Actions; `npm audit --audit-level=high` in CI.
- GitHub Actions pinned to commit SHAs, not tags.
- The Robinhood MCP server is pinned to an exact version and only updated deliberately, with its tool list re-checked against the allowlists.
- Fewer dependencies is a security feature: indicators and the checklist are hand-written. UI components come from shadcn/ui, which copies each component's source into the repo, so only the components actually used add code, and that code can be read and reviewed.

### Agent

- Text the agent reads is untrusted. It can sway a proposal, but it cannot place an order: the agent has no order tool, every order passes the checklist, and entries need your approval and PIN.
- The agent gets no general web or shell tools. Its tools are the read-only Robinhood tools and the read-only Dawn tool server.

### Account

- The trading account is small and separately funded. Its balance is the outermost loss limit.
- The app runs as a normal user, never as administrator.

### Repository

- Secrets live outside the repo. `.gitignore` covers `.env` and database files from the first commit, and `.env.example` lists variable names with no values.
- gitleaks runs in CI on every push and as a local pre-commit hook.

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
    app/                # Next.js pages and /api route handlers
    components/         # React components
    lib/
      db.ts             # Prisma client
      ingest/           # MarketDataProvider + Robinhood MCP client
      indicators/       # SMA, RSI, ATR: pure functions
      screen/           # rule set, score, stops and targets
      backtest/         # no-look-ahead backtest
      agent/            # CLI runner, zod output schema
      checklist/        # entry and exit checklists
      execution/        # executor, status polling, exit monitor
      scoring/          # suggestion scoring job
  worker/               # scheduler process
  mcp-server/           # local read-only MCP tool server
  agent/
    prompts/            # run prompt, versioned
    mcp.suggest.json    # read-only tool set
    mcp.execute.json    # order tool only (fallback path)
    .claude/settings.json
    hooks/              # PreToolUse order validator
  electron/             # phase 6
  tests/
  .github/workflows/ci.yml
```

## Testing

- **Checklist:** a test for every rule, including boundary values, and that the first failing rule is the one reported. This is the code that most needs to be right.
- **Indicators:** known inputs against hand-checked values.
- **Backtest:** the look-ahead test (truncating future bars leaves past signals unchanged), plus a small synthetic series with a known hit rate.
- **Ingest:** recorded MCP responses as fixtures; idempotent upserts and gaps.
- **Agent runner:** fixture CLI outputs covering valid, malformed, empty, and "symbol not a survivor".
- **Executor:** fake MCP server; a second submit for the same suggestion is refused and a parameter mismatch is rejected.
- **CI:** `tsc`, ESLint, Vitest, and gitleaks on every push.

## Build order

| Phase | Deliverable | Done when |
|---|---|---|
| 0. Setup | Private repo, Next.js + Prisma scaffold, `.env.example`, CI skeleton | First push is clean and CI passes |
| 1. Market data | Ingest, schema, worker, tests | Watchlist bars and portfolio snapshots refresh on schedule |
| 2. Dashboard | Watchlist, chart, portfolio | You can open it each morning and trust the numbers |
| 3. Screen and backtest | Indicators, rule set, backtest gate, screener view | Every watchlist symbol shows a score, a hit rate, and why it passed or failed |
| 4. Agent, suggestions only | Runner, tool server, inbox, scoring | Suggestions accumulate with scores; nothing can execute |
| 5. Live with guardrails | Checklist, approvals, executor, exit monitor, kill switch | One small approved entry and its exit go end to end and show on the chart |
| 6. Polish | Electron shell, README, screenshots or demo video, full CI | Ready to show in an interview |

Phase 5 does not start until the checklist tests pass and a few weeks of phase 4 scores exist.

## MCP tool inventory

Fill this in from the Robinhood MCP server's actual tool list before phase 1. It decides the allowlists.

| Tool | Read or write | Used by |
|---|---|---|
| _to fill_ | read | ingest, agent |
| _to fill_ | write (orders) | executor only |

## Open questions

1. Does the Robinhood MCP expose enough daily history for 20+ backtest samples per symbol? If not, pick a market data API for history.
2. Can a non-Claude MCP client authenticate to the Robinhood MCP? This picks the preferred or fallback executor path.
3. Does the Robinhood MCP support broker-side stop orders? If so, place one with each entry.
4. Starting rule set, score threshold, minimum hit rate, and stop/target ATR multiples.
5. How often should the agent run, and what monthly Claude spend is acceptable?
6. Starting values for the risk limits: risk per trade, max order value, concentration, max open positions, daily loss, orders per day.
