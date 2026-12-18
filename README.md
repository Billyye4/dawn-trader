<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/brand/dawn-logo-dark.svg">
    <img src="design/brand/dawn-logo.svg" alt="Dawn" height="64">
  </picture>
</h1>

*Proposals at dawn, decisions in code.*

A personal stock dashboard with an LLM agent that can trade a small, separately funded Robinhood account, where every decision to place an order is made by deterministic code rather than the model.

- Watchlist, price charts, and portfolio in one local dashboard
- Entries gated on evidence: a quant score computed before any model sees the data, plus a no-look-ahead backtest of the same rules
- An agent (Claude CLI, headless) that proposes entries with written reasoning but holds no order tools
- A checklist that returns either an approved order or the first rule that failed, your approval on every entry, and automatic stop/target exits
- A full audit trail: every screened symbol, every proposal, every check

The app has four color themes, each with light and dark modes; see [design/brand](design/brand/README.md).

<details>
<summary><b>Why "Dawn"?</b></summary>

<br>

Because that's when it does its work. The agent runs before the market opens, so by the time you're up, its proposals are waiting with their reasons, their checks, and the rule that blocked any it couldn't send. The whole routine is a few minutes at sunrise: read, approve or reject, close the app.

It's also a fresh start. Dawn is a from-scratch rebuild of an earlier dashboard, StockDash, with the lessons kept and the code left behind.

And it's meant to be calm. Most trading apps are named to make you move fast; this one is built to slow the risky decisions down. The logo says the same thing: the sun is rising but never touches the horizon, and the horizon line is never broken.

</details>

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design and build plan, [CHANGELOG.md](CHANGELOG.md) for what changed in each version, and [docs/VERSIONING.md](docs/VERSIONING.md) for how versions are numbered.

## Status

Version 0.5.0. Market data, dashboard, phase 3 screening/backtesting, and the phase 4 suggestions agent are built. Screener shows versioned scores, rule failures, in-sample and retrospective holdout results, stored runs, and replay. Automated tests and manual demo checks pass, including the follow-up run-selection fixes. Data comes from Robinhood through read-only Claude CLI calls; nothing can place an order yet. Real-data validation and rule adoption remain pending. Phase 4 adds the read-only suggestions agent, inbox, scoring against baselines, and budget controls; it is off by default, and its first live-model run and real-data track record are still pending. The validation gate is strict enough that most symbols are expected to be blocked (open question 5 in ARCHITECTURE.md). The worker has been running on real Robinhood data since 2026-12-17. Today shows a cash reserve for the Claude subscription (changeable in Settings), a reminder before its billing day, and the cycle's earnings goal. Next is phase 5, live trading with guardrails. It doesn't start until its checklist tests pass and a few weeks of phase 4 scores exist, so the agent's suggestions have a track record before any of them can lead to an order. See the build order in [ARCHITECTURE.md](ARCHITECTURE.md#build-order).

To look around without a Robinhood account, run `npm run demo`: it builds a separate database of made-up companies with generated prices and opens the app at http://127.0.0.1:3001, with a "Demo data" banner on every screen.

## Stack

TypeScript, Next.js, Prisma with SQLite, Vitest, zod. Electron comes in the polish phase.

## Getting started

Requires Node 24 or later.

```sh
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```

The app runs at http://127.0.0.1:3000 and listens on localhost only.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the dev server |
| `npm run build` | Production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript, no output |
| `npm test` | Run tests once |
| `npm run test:watch` | Run tests on every change |
| `npm run db:migrate` | Apply schema changes and create a migration |
| `npm run db:generate` | Regenerate the Prisma client |
| `npm run check:changelog` | Check CHANGELOG.md matches the package version |
| `npm run check:sensitive` | Check staged changes for secrets, personal details, and real account data; `-- --all` checks all history. Runs on its own before every commit and push |
| `npm run audit:privacy` | Check that nothing private is visible to others: every commit on every branch and tag, plus PR, issue, comment and release text on GitHub, secret-scanning alerts, CI artifacts and tracked files. Needs the `gh` CLI. Run it before each release |
| `npm run worker` | Refresh market data on a schedule, back up nightly, check a backup weekly. It runs at below-normal priority and uses about 130 MB; `node --import tsx worker/index.ts` starts it without npm's extra process (about 60 MB) |
| `npm run agent` | Request research suggestions; `-- --score` scores pending horizons without model calls |
| `npm run screen` | Screen stored bars and persist both period backtests; `-- --as-of YYYY-MM-DD` creates a replay |
| `npm run watchlist` | List the watchlist; `-- add SPY QQQ` or `-- remove QQQ` to change it |
| `npm run backup` | Back up now; `-- verify` checks the newest backup restores, `-- list` lists them |
| `npm run demo` | Rebuild the demo database and start the app on it at port 3001; `-- --seed-only` just rebuilds it |
| `npm run probe:robinhood` | Check the Claude CLI and Robinhood setup with read-only calls |

## Phase 3

Back up first (`npm run backup`), then apply the additive tables with `node node_modules/prisma/build/index.js migrate deploy`. Run `npm run screen` after the worker has collected daily bars and open Screener. It shows each symbol's score, first failed rule, Wilson range, closed/pending sample counts, and net returns for both periods. Repeated identical inputs reuse their stored snapshot. Replay uses current stored history, including any revisions; it cannot reconstruct what the broker reported at an earlier time.

The initial `trend-v1` rules remain experimental. The [validation protocol](docs/research/phase-3-validation.md) records costs, the fixed holdout cutoff, gates, and limitations. No rule version has been adopted for trading. The first dense Screener uses a semantic HTML table; a table library can be added when interactive sorting and filtering need it.

For issues, branches, review, and PRs, see [CONTRIBUTING.md](CONTRIBUTING.md). Draft phase 3 issue and PR descriptions are in [docs/development](docs/development/).

## Phase 4

Inbox shows agent suggestions only; Agent shows run status, costs/reservations, and 1/5/20-session results against top-score and random baselines. There are no approval or execution controls yet.

The agent is off by default, and is always disabled on a demo database. To enable real, paid research after the worker has collected prices and a current screen has eligible candidates, set these in .env and restart:

```dotenv
DAWN_AGENT_ENABLED="true"
DAWN_AGENT_MODEL="sonnet"
DAWN_AGENT_MONTHLY_USD="10"
DAWN_AGENT_MAX_RUN_USD="0.50"
```

Run on demand with `npm run agent` or the Agent button. The worker checks the pre-open and midday slots. `npm run agent -- --score` scores pending horizons without calling Claude. Fresh candidate and SPY quotes are required; missing, stale, or ineligible inputs are logged as skipped.

Apply the new migration after backing up: `node node_modules/prisma/build/index.js migrate deploy`. See [phase 4 policy](docs/research/phase-4-agent.md) for exact scoring dates, budget behavior, stranded-run recovery and usage settlement. The live model integration and real-data track record remain unverified until exercised with eligible candidates.

## Running in the background

Dawn is meant to run all day without getting in the way.

- **Worker:** `node --import tsx worker/index.ts` (or `npm run worker`, which adds npm's own process). It runs at below-normal priority and holds about 130 MB. It refreshes quotes and the portfolio together every 15 minutes while the market is open and hourly otherwise, one short Claude CLI run each time, and backs off up to an hour while Robinhood is unreachable.
- **Dashboard:** for daily use, run `npm run build` once after pulling, then `npm start`. Measured on the demo database: about 140 MB and no idle CPU, against about 800 MB for `npm run dev`. Use `npm run dev` only while changing code.

## Cash reserve

Settings > Cash reserve sets the cash kept back for your Claude subscription ($20 by default), its billing day, and how early Today reminds you to withdraw it. Dawn never moves money. Today also shows this billing cycle's earnings goal. After pulling this change, back up (`npm run backup`) and apply the new migration with `node node_modules/prisma/build/index.js migrate deploy`; until then, Today and Settings fail to load.

## Secrets

Secrets go in `.env`, which Git ignores. `.env.example` lists every variable with no real values, and `src/lib/env.ts` validates them at startup.

Because the repository is public, a check runs before every commit and every push and refuses secrets, personal details, and real account data (see `scripts/check-sensitive.mjs`). `npm install` turns it on. To have it also look for your name or personal email, list them, one per line, in `.sensitive-terms` at the repo root; Git ignores that file.
