<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/brand/dawn-logo-dark.svg">
    <img src="design/brand/dawn-logo.svg" alt="Dawn" height="64">
  </picture>
</h1>

*Proposals at dawn, decisions in code.*

A personal stock dashboard with an LLM agent that can trade a small, separately funded Robinhood account, where every decision to place an order is made by deterministic code rather than the model.

- Watchlist, 15-minute, daily and weekly price charts, portfolio, and account value over time in one local dashboard
- Entries gated on evidence: a quant score computed before any model sees the data, plus a no-look-ahead backtest of the same rules
- An agent (Claude CLI, headless) that proposes entries with written reasoning but holds no order tools
- A checklist that returns either an approved order or the first rule that failed, your approval on every entry, and automatic exits at the stop, the target or after 20 trading days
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

Version 0.5.1. Market data, dashboard, phase 3 screening/backtesting, and the phase 4 suggestions agent are built. Screener shows versioned scores, rule failures, in-sample and retrospective holdout results, stored runs, and replay. Automated tests and manual demo checks pass, including the follow-up run-selection fixes. Data comes from Robinhood through read-only Claude CLI calls; nothing can place an order yet. Real-data validation and rule adoption remain pending: the first real-data run showed the current gate can't pass any symbol, and a draft `validation-v2` is in [docs/research](docs/research/validation-v2.md). That check ran on 5 years of 50 large US stocks Dawn had never examined, with the verdict rule fixed in advance: no edge shown. `trend-v1`'s entries did worse than random entries with the same exits ([result](docs/research/trend-v1-cross-check.md#result)), so no rule set is ready for a forward test yet. A pre-registered search for a replacement found none either: six candidate rules made money on 74 large stocks, but none beat holding SPY over the same days ([docs/research/trend-v2-design.md](docs/research/trend-v2-design.md)). Buying after a company beats earnings expectations didn't beat SPY either, in a test of three more rules written down in advance ([docs/research/earnings-v1-design.md](docs/research/earnings-v1-design.md)). A test written down in advance also compared ways to sell: after 20 trading days, neither holding a stock nor swapping it for a stronger one beat selling it, so Dawn's exit monitor sells then too ([docs/research/hold-v1-design.md](docs/research/hold-v1-design.md#result)). Nor did trailing stops, with or without a loss limit, clearly beat Dawn's stop and target ([docs/research/exit-v1-design.md](docs/research/exit-v1-design.md#result)). Phase 4 adds the read-only suggestions agent, inbox, scoring against baselines, and budget controls; it is off by default, and its first live-model run and real-data track record are still pending. The validation gate is strict enough that most symbols are expected to be blocked (open question 5 in ARCHITECTURE.md). The worker has been running on real Robinhood data since 2026-12-17. Today shows a cash reserve for the Claude subscription (changeable in Settings), a reminder before its billing day, and the cycle's earnings goal. Each portfolio refresh also reads the agentic account's orders and Robinhood's trade approvals setting: any order Dawn didn't place shows as a red alert on Today until you mark it seen (see [If something looks wrong](#if-something-looks-wrong)). Today also shows whether the worker is running, from a heartbeat it writes every minute, and `npm run worker:task` keeps it running without a window. `npm run audit:all` runs the full quality, privacy and security audit in one command. Next is phase 5, live trading with guardrails. Its checklist, the code that approves or blocks every order, is built and tested with its starting limits. The inbox shows what it decides for each agent suggestion. A pick that passed the backtest gate can be approved with your PIN. Sending an approved order, following it, cancelling it, and selling at its stop or target, with the stop held at the broker and stock splits included, are built and tested, but only against a pretend broker in the demo: on your own database nothing can send an order. The code for Robinhood's real order tools is written, but it's connected to nothing: only a preview you ask for by hand (`npm run order:preview`) uses it. Real previews were read correctly on 2026-12-31, and everything else in it is tested only with made-up answers. A research-mode pick takes a practice Yes or No (see [Answering suggestions](#answering-suggestions)). One of its rules blocks new entries in the week before a company reports earnings, from a calendar the worker fetches each weekday morning. Others keep Dawn from day trading: no buying a stock already bought or sold that day, at most 2 possible day trades in 5 trading days, and on the day of purchase a stop sells only if the drop is severe (twice the planned stop distance), so an ordinary stop-out waits for the next day. Another keeps stocks that tend to fall together, such as AI and chip makers, to at most half the account. Every limit can be changed in Settings > Risk limits: lowering one applies at once, while raising one needs a PIN (6 to 12 digits, set in Settings > Safety) and waits for the next market open, skipping weekends and market holidays. After pulling that change, back up (`npm run backup`) and run `node node_modules/prisma/build/index.js migrate deploy` before restarting the worker. Since the backtest gate passes no stock yet, the agent has a research mode, off by default: it picks from stocks that pass the screen, labelled and scored apart, so its track record can start. Agent and Today also show the scored picks as pretend dollars next to the baselines and SPY. The kill switch in the header stops the agent at once and turns itself on for an order Dawn didn't place, and the worker shows Windows alerts for things that need attention (see [Kill switch and alerts](#kill-switch-and-alerts)). The Screener shows whether each stock's last earnings beat or missed what analysts expected, for reading only. The header shows how much of your Claude plan's 5-hour and weekly limits is used. The Picks page scores the stocks you choose yourself against SPY (see [Your own picks](#your-own-picks)). Live trading doesn't start until a few weeks of phase 4 scores exist and a rule set passes validation, so the agent's suggestions have a track record before any of them can lead to an order. See the build order in [ARCHITECTURE.md](ARCHITECTURE.md#build-order).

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
| `npm run check:sensitive` | Check staged changes for secrets, personal details, and real account data; `-- --all` checks all history and names the commit. In history only, a dollar figure your account first showed after the commit is listed as skipped, since it can't have been copied. Runs on its own before every commit and push |
| `npm run audit:all` | The whole audit in one command, before every commit, push and PR. It runs the quality checks (changelog, typecheck, lint, tests, build), then privacy and security in the repo (the sensitive check on uncommitted changes, `audit:privacy`, `npm audit`, git ignoring private paths) and on this PC (Codex's sandbox access, the 43 Robinhood deny rules, where Robinhood is registered, `data/probe`, network listeners, leftover temp folders, BitLocker). Read-only; prints to your terminal only. `-- --quick` skips the quality checks. Comparing the work with the plan stays a manual step |
| `npm run audit:privacy` | Check that nothing private is visible to others: every commit on every branch and tag, plus PR, issue, comment and release text on GitHub, secret-scanning alerts, CI artifacts and tracked files. Needs the `gh` CLI. Run it before each release |
| `npm run update` | Update Dawn on this PC in one step (see [Updating](#updating)) |
| `npm run worker:task` | Keep the worker running without a window: `-- -Install` creates a Windows scheduled task, for your account only, that starts it a minute after you sign in and again if it crashes, and a second one that looks every 10 minutes whether it's on, starts it again if it ended by itself (at most 3 times a day) and shows an alert; `-- -Stop`, `-- -Start` and `-- -Remove` control it, and starting it updates tasks from an older version, then waits until the worker is up and stays up. With no option it shows what it would set up and the current state. No admin, no stored password; logs go to `logs/worker.log` and `logs/worker-check.log` next to the database |
| `npm run worker` | Refresh market data on a schedule, back up nightly, check a backup weekly. It runs at below-normal priority and uses about 130 MB; `node --import tsx worker/index.ts` starts it without npm's extra process (about 60 MB) |
| `npm run agent` | Request research suggestions; `-- --score` scores pending horizons without model calls |
| `npm run screen` | Screen stored bars and persist both period backtests; `-- --as-of YYYY-MM-DD` creates a replay |
| `npm run watchlist` | List the watchlist; `-- add SPY QQQ` or `-- remove QQQ` to change it. Up to 50 symbols, and none of the 75 stocks held back for research |
| `npm run backup` | Back up now, always to a new file (the newest 10 made by hand are kept, apart from the nightly ones); `-- verify` checks the newest backup restores, `-- list` lists them |
| `npm run pin:reset -- --yes` | Clear a forgotten PIN, so you can set a new one in Settings > Safety. Only from a terminal on this computer; the reset is logged |
| `npm run kill-switch` | Show whether the kill switch is on; `-- --on` turns it on when the dashboard is down, and `-- --halt` also stops selling. Turning it off needs your PIN, in Settings |
| `npm run demo` | Rebuild the demo database and start the app on it at port 3001; `-- --seed-only` just rebuilds it |
| `npm run earnings -- --backfill` | Fetch the watchlist's earnings results from the last 4 months for the Screener. Run it once after setting up and again after adding a symbol; the worker keeps new results by itself. Four short Claude CLI runs |
| `npm run earnings -- --check` | See how far back Robinhood's earnings history goes. Seven short Claude CLI runs; prints counts, never results |
| `npm run research:fetch` | Fetch 5 years of daily bars for the research list (150 large US stocks Dawn only uses to test rules, never trades or suggests) and SPY. Reads Robinhood in about 16 Claude CLI runs the first time; a rerun only fetches what's missing |
| `npm run research` | Run the pre-registered `trend-v1` cross-check on that history and print the verdict ([docs/research/trend-v1-cross-check.md](docs/research/trend-v1-cross-check.md)). Reads only the database |
| `npm run research:design` | Measure the six pre-registered `trend-v2` candidates on the learn group and nominate at most one ([docs/research/trend-v2-design.md](docs/research/trend-v2-design.md)). Reads only the database |
| `npm run research:earnings-fetch` | Fetch the 75 learn stocks' earnings results since December 2021 for the `earnings-v1` test. 59 short Claude CLI runs the first time; safe to stop and rerun, since it asks only for what's missing. Prints counts, never results |
| `npm run research:earnings` | Run the pre-registered `earnings-v1` test on them and nominate at most one rule ([docs/research/earnings-v1-design.md](docs/research/earnings-v1-design.md)). Reads only the database |
| `npm run research:hold` | Run the pre-registered `hold-v1` test: after 20 trading days, does holding a stock, or swapping it for a stronger one, beat selling it? ([docs/research/hold-v1-design.md](docs/research/hold-v1-design.md)). Reads only the database |
| `npm run research:exits` | Run the pre-registered `exit-v1` test: do trailing stops, with or without a loss limit, beat Dawn's stop and target? ([docs/research/exit-v1-design.md](docs/research/exit-v1-design.md)). Reads only the database |
| `npm run refresh` | Refresh quotes and the portfolio once, now, whatever the schedule says (one Claude CLI run). It also runs the unknown-order check, so use it to check the account on a weekend, when the worker doesn't refresh. Safe while the worker runs |
| `npm run probe:robinhood` | Check the Claude CLI and Robinhood setup with read-only calls, and the managed-settings lock if it's installed |
| `npm run order:preview -- SYMBOL` | Ask Robinhood what it would do with a buy and a stop, during market hours. It can't place an order, saves nothing, and first needs one deny rule taken out for a moment; it says which |
| `npm run probe:robinhood -- --candles` | Check Robinhood's prices against the stored candles; read-only, prints no prices |
| `npm run lock:managed` | Build the optional managed-settings lock (`data/managed-settings.json`) and print the two admin commands that install it |

## Phase 3

Back up first (`npm run backup`), then apply the additive tables with `node node_modules/prisma/build/index.js migrate deploy`. Run `npm run screen` after the worker has collected daily bars and open Screener. It shows each symbol's score, first failed rule, Wilson range, closed/pending sample counts, and net returns for both periods. Repeated identical inputs reuse their stored snapshot. Replay uses current stored history, including any revisions; it cannot reconstruct what the broker reported at an earlier time.

The initial `trend-v1` rules remain experimental. The [validation protocol](docs/research/phase-3-validation.md) records costs, the fixed holdout cutoff, gates, and limitations. No rule version has been adopted for trading. The first dense Screener uses a semantic HTML table; a table library can be added when interactive sorting and filtering need it.

For issues, branches, review, and PRs, see [CONTRIBUTING.md](CONTRIBUTING.md). Draft phase 3 issue and PR descriptions are in [docs/development](docs/development/).

## Phase 4

Inbox shows agent suggestions only; Agent shows run status, costs/reservations, and 1/5/20-session results against strongest-trend and random baselines. Approving a pick doesn't send an order yet.

The agent is off by default, and is always disabled on a demo database. To enable real, paid research after the worker has collected prices and a current screen has eligible candidates, set these in .env and restart:

```dotenv
DAWN_AGENT_ENABLED="true"
DAWN_AGENT_MODEL="sonnet"
DAWN_AGENT_MONTHLY_USD="10"
DAWN_AGENT_MAX_RUN_USD="0.50"
```

**Research mode.** While no stock passes the backtest gate, every agent run is skipped, so no track record builds. Set `DAWN_AGENT_RESEARCH_MODE="true"` to let the agent pick from the stocks that pass the quant screen instead. Those runs are labelled "Research mode (failed the gate)", scored in their own table on the Agent page, and blocked by the checklist like any stock that fails the gate. How their results will be judged is fixed in advance in [docs/research/agent-research-mode-v3.md](docs/research/agent-research-mode-v3.md), which counts only runs whose screen covered its 30 stocks. Research mode adds a migration (`agent_candidate_policy`): back up, then run `node node_modules/prisma/build/index.js migrate deploy`, or Agent and Inbox fail to load.

Run on demand with `npm run agent` or the Agent button. The worker checks the pre-open and midday slots. `npm run agent -- --score` scores pending horizons without calling Claude. `npm run agent -- --check` checks, for free, that the installed Claude CLI accepts the agent's arguments; run it after updating the CLI. Fresh candidate and SPY quotes are required; missing, stale, or ineligible inputs are logged as skipped.

Apply the new migration after backing up: `node node_modules/prisma/build/index.js migrate deploy`. See [phase 4 policy](docs/research/phase-4-agent.md) for exact scoring dates, budget behavior, stranded-run recovery and usage settlement. The live model integration and real-data track record remain unverified until exercised with eligible candidates.

## Running in the background

Dawn is meant to run all day without getting in the way.

- **Worker:** `node --import tsx worker/index.ts` (or `npm run worker`, which adds npm's own process). It runs at below-normal priority and holds about 130 MB. It refreshes quotes and the portfolio together every 15 minutes while the market is open and hourly otherwise, one short Claude CLI run each time, and backs off up to an hour while Robinhood is unreachable. It doesn't refresh from Friday 8 PM to Sunday 8 PM ET, when Robinhood is closed; `npm.cmd run refresh` refreshes once by hand. To keep it running without a PowerShell window, stop it (Ctrl+C) and run `npm.cmd run worker:task -- -Install` once: it then starts a minute after you sign in and again after a crash. Today's health panel starts with a Worker line, and every page shows a notice while the worker is off or stuck. If it ended without being stopped, Windows starts it again within about 15 minutes and shows an alert on this PC.
- **Dashboard:** for daily use, run `npm start` (`npm run update` builds it). Measured on the demo database: about 140 MB and no idle CPU, against about 800 MB for `npm run dev`. Use `npm run dev` only while changing code.

## Updating

```powershell
npm.cmd run update
```

It checks that updating is safe, stops the worker and the dashboard, backs up the database and checks the backup, gets the newest `main`, installs packages if they changed, builds, updates the database, and starts both again, the dashboard in a window of its own. It ends with "Done" only once the worker has stayed up and the dashboard answers. The worker needs its scheduled task first (`npm.cmd run worker:task -- -Install`).

- **If it stops before the new code arrives,** your old version starts again.
- **If it stops after that,** it says what failed, whether the database was changed, and where the backup is. Running it again picks up from there. It never restores a backup by itself.
- **Ctrl+C** finishes the current step, then stops the same way.
- Everything the steps printed is in `data/update.log`.

It does every step that the sections below ask for after pulling a change, except one-time commands such as `npm run earnings -- --backfill`.

## If something looks wrong

Dawn can't place real orders yet, and you don't trade by hand in the agentic account, so an order on Today's red alert that you don't recognize means something else used the account's agent connection. Dawn turns its kill switch on by itself and shows a Windows alert, but that only stops Dawn, not whatever placed the order. Robinhood also sends a push notification for every agent trade. In order:

1. **Disconnect the agent in the Robinhood app:** your MCP account's tab, then tap the connected agent. This works even if this PC is compromised.
2. Run `claude mcp logout robinhood-trading`, which asks Robinhood to revoke the Claude CLI's saved sign-in. (`claude mcp remove` only deletes the local copy.)
3. Change your Robinhood password. Robinhood's "secure your account" option signs out every device.
4. Check Activity in the Robinhood app for orders, then mark them seen on Today. Only then can you turn the kill switch off, in Settings with your PIN.
5. Reconnect through `/mcp` in `claude` only once the PC is clean, then run `npm.cmd run probe:robinhood`.

Why: on Windows the Claude CLI keeps the Robinhood sign-in as a plain file under your user folder, and it refreshes itself. A program running as you could copy it and trade without going through Claude. BitLocker protects that file if the PC or drive is stolen; the account's small balance, Robinhood's alerts, Dawn's alert and disconnecting fast limit the damage otherwise. See [docs/research/unattended-orders.md](docs/research/unattended-orders.md).

**Optional managed-settings lock.** `npm.cmd run lock:managed` builds an admin-only Claude Code settings file that denies the 40 Robinhood tools Dawn never uses (other order types, approval decisions, watchlist, alert, scanner and chart changes, banking reads). Your normal Claude settings can be edited by any program running as you; this file needs an administrator, and nothing else can lift it. It doesn't change what Dawn can do, and it doesn't protect a stolen sign-in. Install it from an admin PowerShell with the two commands the script prints, then run the probe, which checks it's in effect. If the file is ever damaged, every Claude Code session refuses to start until you fix or delete it (as administrator).

## Answering suggestions

The Inbox has three tabs: Waiting, Blocked (with the rule that stops each one now) and History. Every suggestion expires when the market closes that day, or the next trading day if it was made after the close.

- **Picks that passed the backtest gate:** Approve shows the exact order and needs your PIN. Reject and Withdraw don't. The kill switch cancels every open approval. On your own database nothing is sent, because Dawn can't place real orders yet. Approving also needs both hard ceilings set in `.env`.
- **Research-mode picks:** these can never become orders. Answer Yes or No for practice; the Agent page compares your Yes picks with your No picks over the next 5 trading days. How that's measured was fixed before the first answer: [docs/research/practice-answers.md](docs/research/practice-answers.md).

After pulling this change, stop the worker and dashboard, back up (`npm run backup`), run `node node_modules/prisma/build/index.js migrate deploy` (migration `approvals`), build, and start both.

## Your own picks

The Picks page keeps a record of the stocks you choose yourself, so you can see whether your picks beat SPY. Log every stock you'd seriously buy, when you have the idea, even if you don't buy it.

- **Scoring** starts at that day's close (the next trading day's after hours) and ends 21 trading days later. Each pick is compared with SPY and with five watched stocks that move about as much. Averages say "too few to judge" until there are at least 40 scored picks spread over enough time.
- **It's an honest record:** Dawn sets the time, and a pick can't be edited or deleted. One logged by mistake can be withdrawn only before that day's close.
- **It stays private:** notes are kept in your local database and its backups, and are never logged. The agent never sees your picks, and nothing is bought or sold.

How it's judged was fixed before the first pick: [docs/research/my-picks.md](docs/research/my-picks.md).

After pulling this change, stop the worker and dashboard, back up (`npm run backup`), run `node node_modules/prisma/build/index.js migrate deploy` (migration `my_picks`) and `node node_modules/prisma/build/index.js generate`, build, and start both.

## Orders (demo only)

`npm run demo` shows what happens after you approve, using a pretend broker. Mark the made-up unknown order as seen on Today, set a PIN and turn the kill switch off in Settings, then approve the two sample orders in the Inbox. One fills in steps and shows on Positions. The other never fills and is cancelled after 2 minutes (10 by default outside the demo; change it in Settings > Risk limits). The demo ignores market hours for sending, but its picks still expire at the market close, so one started just before 4 PM ET leaves little time.

- **Checked again first.** Just before sending, Dawn reads the price and account and runs the whole checklist again. It sends exactly what you approved or nothing, and the Inbox says why.
- **Sent once.** The order is written down before it goes out. If no clear answer comes back, Dawn looks for it in the account and never sends it again. If it can't find it, the kill switch turns on until you check and answer on Positions, with your PIN.
- **Cancelled when it should be.** The kill switch, withdrawing your approval, the price reaching the stop, or the market closing cancels whatever hasn't filled. Shares already bought are kept.

After pulling this change, stop the worker and dashboard, back up, run the same `migrate deploy` command (migration `orders`, two empty tables), build, and start both.

### Selling at a stop, at a target or after 20 days

Once a buy fills, Dawn leaves a stop at the broker for those shares, so they're protected even while your PC is off. Dawn itself watches for the target and the 20th trading day, and sells then. Prices are read every 15 minutes while each stop is held, and every minute near a target or when a stop is missing.

In the demo, AURORA falls to its stop and the broker sells it. LANTRN climbs to its target within about 3 minutes, so its stop is cancelled first and then Dawn sells. MERIDN is sold because it has been held for more than 20 trading days. HALCYN splits 2-for-1 and is kept, with a new stop. Dawn's own first sale is made not to fill, so you can see it cancelled and sent again. If you approve GRANIT, it dips under its stop after it fills and is kept, because it was bought today and its stop waits lower for the day.

- **After 20 trading days.** A stock that has reached neither level is sold in the last 15 minutes of its 20th trading day, counting the day it was bought. If your PC was off then, it's sold at the first check after that. The backtest does the same, and [holding longer did worse](docs/research/hold-v1-design.md#result). Positions shows the date.
- **Only what Dawn bought.** Stocks that were already in the account, or that you bought, are never sold.
- **Not on the day of purchase,** unless the price falls twice as far as the stop (Settings > Risk limits). Otherwise it would be a day trade.
- **A stop isn't a promised price.** After a gap or a fast fall, a sale can go for much less than the stop.
- **A stock split isn't a crash.** Before a sale, Dawn checks whether past prices or the share count changed the way a split changes them. If so, it moves the shares, stop and target to the new scale and keeps the stock unless it really fell that far. This hasn't met a real split yet.
- **Only the stop works while your PC is off,** and only while the market is open. The target and the 20-day sale need the PC and the worker.
- **The same shares are never offered twice.** Dawn sells only once the broker shows that the stop is gone. For that moment there's no stop.
- **If the broker refuses or ends a stop,** Positions says so, an alert follows after 5 minutes, and Dawn checks the price every minute and sells by itself. If Dawn can't find a stop at all, it stops and asks you, because the stop may still sell the shares.
- **The kill switch doesn't stop it.** "Halt everything", in the same menu, stops Dawn's own selling until you turn it off with your PIN. A stop already at the broker stays there either way.

After pulling this change, stop the worker and dashboard, back up, run the same `migrate deploy` command (migration `exits`), build, and start both. Until it's applied, the kill switch counts as on. The 20-day sale needs no migration: stop both, build, and start both. Stock splits need the same steps as `exits` (migration `stock_splits`), plus `node node_modules/prisma/build/index.js generate` before the build. For stops at the broker, `npm run update` does all of it (migration `broker_stops`).

## Earnings results

Open a stock on the Screener to see its last report: whether profit per share beat, missed or matched what analysts expected. It's for reading only. Nothing in Dawn uses it to pick, screen or block a stock.

After pulling this change, stop the worker and dashboard, back up (`npm run backup`), run `node node_modules/prisma/build/index.js migrate deploy` (migration `earnings_results`), build, and start both. Then run `npm run earnings -- --backfill` once.

Whether a beat is worth acting on was a separate test on stocks Dawn only uses for research. None of its three rules beat SPY, so results stay for reading only ([docs/research/earnings-v1-design.md](docs/research/earnings-v1-design.md#result)). To repeat it, apply migration `research_earnings` the same way, then run `npm run research:earnings-fetch` and `npm run research:earnings`.

## Kill switch and alerts

The red button at the top of every page stops the agent: "Stop now" works at once with no PIN. No agent run starts while it's on, and one already going saves no suggestions; any buy still waiting to fill is cancelled; selling, once Dawn can place orders, isn't stopped; prices, your portfolio, the unknown-order check and backups carry on. Turn it off in Settings > Safety with your PIN. Dawn turns it on by itself if an order it didn't place shows up, or something unexpected happens with one of its own. If Dawn says the switch can't be read, the database is probably missing a migration (below).

The worker shows Windows alerts for things that need you, listed in Settings > Safety > Notifications, where you can turn most of them off and send a test. They never show amounts, symbols or account details. Windows names the sender "Windows PowerShell". Do Not Disturb hides them, and none can appear while the PC sleeps or the worker is stopped.

After pulling this change, stop the worker and dashboard, back up (`npm run backup`), run `node node_modules/prisma/build/index.js migrate deploy` (migration `kill_switch_alerts`), build, and start both. Until the migration is applied, the kill switch counts as on, so no agent run starts.

## Risk limits

Settings has four categories: **General** (appearance, cash reserve, dollar scoring), **Safety** (kill switch, PIN, notifications, backups), **Risk limits** and **Stock themes**. The last two are folded into groups; click one to open it. Save before switching category, because unsaved changes are dropped.

Settings > Risk limits shows each limit the checklist enforces, in dollars, percent or days, with its default and its use now where Dawn can measure it. Lowering a limit applies at once and needs no PIN. Raising one (or, for the reward-to-risk minimum and the earnings blackout, lowering it) needs your PIN and takes effect at 9:30 AM ET on the next weekday; until then it shows as pending and can be cancelled. Set the PIN in Settings > Safety; five wrong tries lock it for 15 minutes, and `npm run pin:reset -- --yes` clears a forgotten one. Nothing can go above the `.env` ceilings. After pulling this change, back up (`npm run backup`) and run `node node_modules/prisma/build/index.js migrate deploy` (migration `risk_limits`), or Settings and Inbox fail to load.

**Stock themes.** Settings > Stock themes groups your watched and held stocks by what tends to move them, such as "AI and chips" or "Energy", with each theme's share of the account. The checklist refuses a buy that would take a theme over "Largest stock theme" (50% by default). For example, with 24% in NVDA and 23% in AMD, a MU order worth 9% would make 56%, so it's refused; one in another theme isn't. The starting list is a judgment, so check it. A stock you add has no theme and can't be bought until you choose one, which needs no PIN. Moving a stock to another theme needs your PIN and waits for the next market open. Nothing is ever sold because of a theme.

## Dollar scoring

Agent and Today show what the agent's picks would have made with a pretend $100 in each one, next to the strongest-trend and random picks and SPY. Each pick is held for 5 trading days and an estimated 0.20% trading cost is taken off. Nothing is bought, and a small number of picks says very little, so the count is always shown. Change the amount in Settings > General > Dollar scoring; it's saved in your browser and never affects the agent, your limits or an order.

## Cash reserve

Settings > General > Cash reserve sets the cash kept back for your Claude subscription ($20 by default), its billing day, and how early Today reminds you to withdraw it. Dawn never moves money. Today also shows this billing cycle's earnings goal. After pulling this change, back up (`npm run backup`) and apply the new migration with `node node_modules/prisma/build/index.js migrate deploy`; until then, Today and Settings fail to load. The unknown-order check adds one more migration (`broker_orders`): after pulling it, back up and run the same command, or Today and the worker fail.

## Credits

The charts are drawn by TradingView Lightweight Charts™, used under the [Apache License 2.0](https://github.com/tradingview/lightweight-charts/blob/master/LICENSE). Its notice:

> TradingView Lightweight Charts™
> Copyright (c) 2025 TradingView, Inc. https://www.tradingview.com/

## Secrets

Secrets go in `.env`, which Git ignores. `.env.example` lists every variable with no real values, and `src/lib/env.ts` validates them at startup.

Because the repository is public, a check runs before every commit and every push and refuses secrets, personal details, and real account data (see `scripts/check-sensitive.mjs`). `npm install` turns it on. To have it also look for your name or personal email, list them, one per line, in `.sensitive-terms` at the repo root; Git ignores that file.
