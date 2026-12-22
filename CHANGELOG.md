# Changelog

All notable changes to Dawn are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow the rules in [docs/VERSIONING.md](docs/VERSIONING.md).

## [Unreleased]

### Added

- The phase 5 checklist, built and tested: `checkEntry` and `checkExit` in `src/lib/checklist/` approve an order or name the first rule it fails, in the order ARCHITECTURE documents. Starting limits agreed 2026-12-19 (1% risk per trade, $100 per order, 25% per symbol, 3 symbols, and more), kept in one validated object so they can be edited later. Hard ceilings `DAWN_MAX_ORDER_USD` and `DAWN_MAX_DAILY_ORDER_USD` in `.env`: while they're unset, no entry is approved. 39 tests, including property tests over 5,000 generated entries that caught 19 of 19 planted bugs. Nothing places orders yet.
- The inbox shows a checklist dry run on each agent suggestion: the order the checklist would size (shares, limit price, dollars at risk, share of the account) or the rule that blocks it, every rule with a mark, and a summary of how often each rule blocks, to show whether the starting limits suit your account. It's computed when the page loads with the limits in force now; nothing is stored or sent. It assumes a fresh quote, regular hours, your approval and the kill switch off, and says so. The demo's agent fixtures now carry a quote, so the demo shows it.
- **Day-trade rules.** Dawn avoids day trades (buying and selling the same stock on the same day), which can flag a small account as a pattern day trader. New checklist rule 13 blocks buying a stock already bought or sold today, and keeps possible day trades within a budget: day trades in the last 5 trading days plus each stock bought today and not yet sold must leave room for this buy (2 by default, editable from 1 to 3). A new exit rule holds sales on the day of purchase until the next trading day unless the loss is severe: at or below the purchase price minus twice the planned stop distance (editable from 1.5× to 5×); a target is never sold that day. Day trades are counted from the order history Dawn already reads, over the last 7 weekdays since Dawn doesn't know market holidays. The phase 5 design now places the day-one broker-side stop at the severe level and moves it at the next open, and the draft `validation-v2` notes that its backtest should model the same rule. The collar, throttle and approval rules move down one number; the inbox dry run shows the new rule. 30 new tests, including property checks that no approved buy exceeds the budget and no same-day sale is short of severe; a mutation check caught 28 of 28 planted bugs. No migration.
- **Earnings-date rule.** Checklist rule 5 blocks a new entry when the symbol reports earnings from today through a blackout window (7 calendar days by default, editable from 1 to 14), because a report can move the price past the stop overnight. The worker fetches Robinhood's earnings calendar at 7:30 AM ET each weekday, before the agent's first run, for the watchlist and held symbols: one `get_earnings_calendar` call covering a week back to 23 days ahead, in its own short Claude CLI run, logged on Today like the other fetches. The rule fails closed: no calendar, one older than 4 days, or one that doesn't cover the whole window blocks too, and a symbol whose fetched data fails validation keeps its old coverage until that goes stale. Exits are never blocked, the agent's tools and prompt are unchanged, and the inbox dry run shows the new rule. Later rules move down one number (the cash reserve is now rule 9). The probe now also reads the calendar, and the response parser matches the real response it recorded. 24 new tests plus new rule, property and schedule tests; a mutation check caught 23 of 23 planted bugs. It adds a migration (`earnings`): back up, then run `node node_modules/prisma/build/index.js migrate deploy` before restarting the worker.

- **Settings > Risk limits.** Every checklist limit can now be changed on the page, in dollars, percent or days, with its default, its use now where Dawn can measure it (stocks held, day trades in 5 trading days, orders in 24 hours), the `.env` ceilings, and the last 10 changes. Making a limit safer applies at once with no PIN. Making it riskier needs a PIN and takes effect at 9:30 AM ET on the next weekday, showing as pending until then, and can be cancelled. Raising a limit is riskier for every limit except the reward-to-risk minimum and the earnings blackout, where lowering is. Each save is checked as it stands now and once pending changes apply, so no combination the rules don't allow can be saved, and cancelling one of two raises that depend on each other is refused. The inbox dry run now uses the limits in force instead of the defaults. The PIN (6 to 12 digits) is set and changed in the same panel and stored as a salted scrypt hash in Dawn's database until the phase 6 app moves it to the Windows credential store; five wrong tries lock it for 15 minutes, and `npm run pin:reset -- --yes` clears a forgotten one from the terminal. PIN events are logged; the PIN never is. 194 new tests, including property tests over random sequences of edits, and a mutation check that caught 25 of 25 planted bugs. It adds a migration (`risk_limits`): back up, then run `node node_modules/prisma/build/index.js migrate deploy`, or Settings and Inbox fail to load.

- **Agent research mode.** `validation-v1` passes no stock, so every agent run was skipped and no track record could build; the first live run (2026-12-21) was skipped too. With `DAWN_AGENT_RESEARCH_MODE="true"` (off by default), a run with no gated candidates falls back to the stocks that passed the quant screen but failed the backtest gate, with the same watchlist, quote and ATR checks. These runs use prompt `suggestions-v3` (v2 plus one paragraph saying every candidate failed the gate and why) and are stored with `candidatePolicy` "screen-only". Gated runs always come first and keep `suggestions-v2`. The Agent page now scores gated and research-mode runs in separate tables, never pooled, with runs, picks, abstentions and skips for each; the inbox labels research-mode picks with the gate failure in plain words. Phase 5 is unchanged: the checklist blocks every stock that fails the gate. How the results will be judged is pre-registered in docs/research/agent-research-mode.md. 29 new tests, including a property test over random screen results; a mutation check caught 14 of 15 planted bugs, and the one miss can't happen in practice (the research set is only built when no gated stock is usable). It adds a migration (`agent_candidate_policy`, one added column): back up, then run `node node_modules/prisma/build/index.js migrate deploy`.

- **Market holidays and early closes.** Dawn knew weekends but not holidays, so on a holiday the header said regular hours were open, and a riskier limit change could take effect on a closed day. `src/lib/market-calendar.ts` now lists the NYSE's official closures and 1 PM closes for 2026 to 2028. The header says "Closed for Christmas Day · opens Monday 9:30 AM ET", or "until 1:00 PM ET" on a short day; riskier limit changes wait for a day the market really opens; the worker refreshes hourly, not every 15 minutes, on closed days and after early closes; and the agent has no scheduled slot on a closed day, or after an early close. Today's health panel says when fewer than 60 days of dates are left; after that Dawn knows only weekends again. A surprise closure has to be added by hand. The day-trade count still uses 7 weekdays, since exact trading days would loosen it. 31 new tests, one of which recomputes every date from its rule; a mutation check caught 19 of 19 planted bugs.

- **Dollar scoring.** Agent and Today show what the agent's picks would have made with a pretend $100 in each one, next to the top-score and random baselines and SPY. It's the existing 5-session scores shown as money, after an estimated 0.20% trading cost; nothing is bought and no scoring changes. A pick counts only once it and both its baselines are scored, gated and research-mode picks stay apart, and the number of picks is always shown with "too few to judge" below 10. Agent also shows progress toward the 40-pick research check and what the agent's runs cost this cycle. The amount is editable in Settings ($1 to $10,000), kept in a browser cookie, and never read by the checklist. No migration. This replaces the earlier design, which used cash above the reserve and would have shown $0 for every pick.

- **Search for a better trading rule, pre-registered.** `trend-v1` showed no edge, so `npm run research:design` measures six fixed candidates (strength against SPY, near the 52-week high, and a dip in an uptrend, each with and without a market filter) on a learn group of 75 stocks, and nominates at most one for a single check on a separate test group. The list grows from 50 to 150 stocks (`universe-v2`); `npm run research:fetch` gets the new ones. The simulation follows the live day-of-purchase rule. Each candidate is compared with its own signals moved to other dates: on made-up prices the older comparison, evenly spread random entries, let useless rules through. Research only: nothing live reads it. **Result, 2026-12-21: none qualifies.** All six made money, but none beat SPY over the same days, so the test group stays unused and no rule is ready for a forward test. See [docs/research/trend-v2-design.md](docs/research/trend-v2-design.md).

- **Kill switch.** The red button at the top of every page now works: "Stop now" takes effect at once with no PIN, and `npm run kill-switch -- --on` does the same from a terminal. While it's on, no agent run starts, scheduled or manual; a run already going saves no suggestions, and its cost still counts. Prices, the portfolio, the unknown-order check, scoring and backups carry on. Dawn turns it on by itself when an order it didn't place shows up. Turning it off needs your PIN, in Settings, and is refused until every such order is marked as seen. If Dawn can't read the switch, it counts as on. Every change is kept with its time and source. A scheduled run skipped by the switch stays skipped, so turning it off never starts a paid run by surprise. Nothing places orders yet, so the part that cancels Dawn's own unfilled orders comes with the executor.
- **Windows alerts.** The worker shows a Windows notification when Dawn stops itself, the agent has new suggestions, the agent needs attention (a scheduled run failed or was blocked by an unknown cost or the budget, or any run got stuck), prices stop updating (3 failed refreshes in a row), or a backup fails; `worker-service.ps1` shows one when it gives up on a crashing worker. The text is fixed: never an amount, a symbol, an account detail or an error message, and nothing leaves the PC. Each event alerts once, even after a restart, is tried up to 3 times, and is never sent when over 12 hours old. Settings > Notifications turns four of them off, sends a test alert, and lists recent ones with any Windows didn't show. Migration `kill_switch_alerts` adds three tables and changes none.
- **Approvals.** The Inbox has Waiting, Blocked and History tabs, and a pick that passed the backtest gate can be approved with your PIN, rejected with a note, or withdrawn. You approve one exact order: if the price moved and the order changed, Dawn refuses and shows the new one. The real checklist runs against your account as last read, with your limits, the `.env` ceilings and the kill switch, and orders already approved count toward the limits. Every suggestion expires at the market close, and the kill switch cancels every open approval for good. Each refusal is recorded with its rule. Today has a "Needs you" section, the Inbox icon a dot, and there's a new Windows alert when an order is waiting for you. Nothing is sent: Dawn still can't place orders. Migration `approvals` adds three tables.
- **Practice answers.** Research-mode picks can never become orders, but you can answer Yes or No before they expire. The Agent page compares the two groups against SPY over the next 5 trading days, starting at that day's close so a late answer gains nothing, and says "too few to judge" until each has 10 scored picks. The method was written down before the first answer ([docs/research/practice-answers.md](docs/research/practice-answers.md)). The agent's own scores don't change.
- **Earnings results on the Screener.** Opening a stock now shows its last report: beat, missed or as expected, with the reported and expected profit per share. The weekday earnings fetch already received these figures and dropped them, so keeping them costs nothing extra. They're for reading only: the screen, the gate, the agent and the checklist don't use them, and an odd figure is stored as unknown rather than costing Dawn the report date. `npm run earnings -- --backfill` gets the watchlist's last 4 months, and `npm run earnings -- --check` shows how far back Robinhood's history goes, asking about past dates only for stocks that aren't on the research list and printing counts, never results. Whether beating expectations is worth a rule is tested separately (next item). Migration `20261222180000_earnings_results` adds five empty columns.
- **Earnings test, pre-registered.** `npm run research:earnings` measures whether buying after a company beats expectations shows better timing than chance: three fixed rules on the 75 learn stocks, with at most one nominated for a single check on the test stocks. The rules, dates and pass marks were written down before any of the results were fetched ([docs/research/earnings-v1-design.md](docs/research/earnings-v1-design.md)). The comparison with shifted dates now moves all stocks together and never by only a few days: on made-up prices the older way understated the luck that companies reporting in the same weeks share. `npm run research:earnings-fetch` gets about five years of results into tables of their own, which the Screener, the agent and the checklist never read (migration `20261222200000_research_earnings`). Research only: nothing live changes. **Result, 2026-12-22: none qualifies.** All three rules made money, but none beat SPY over the same days, so the test stocks stay unused and the Screener keeps showing earnings for reading only.

### Changed

- **The agent is now compared with the strongest trend, not the "top score".** Every stock that passes the screen scores 100, so "top score" was always a tie, settled alphabetically. The new comparison is the stock furthest above its 50-day average, measured in its own usual daily swings, and the agent's second and third picks are compared with the second and third strongest instead of the same stock again. Agent explains the rule and says how many scored picks had more than one stock to choose from, since with one stock every comparison has to match. The screen, the gate, the prompts, the random pick and the scoring don't change, and the agent isn't told the ranking. No pick had been saved, so nothing is thrown away; the research check is re-registered as [agent-research-mode-v2](docs/research/agent-research-mode-v2.md). No migration.
- The open-positions limit is now a limit on distinct symbols held; buying more of a symbol already held uses no new slot.

### Fixed

- **The agent could never run.** Its first live run (2026-12-21 midday, research mode) failed in under a second: the Claude CLI refused the answer format Dawn sent with `--json-schema`, because zod 4 labels it JSON Schema draft 2020-12 and the CLI's validator only knows draft-07. Every run, gated or research mode, would have failed the same way before reaching the model, so it cost nothing; the held $0.50 was settled to $0 with `npm run agent -- --settle 2 0`. The schema is now generated as draft-07. The fake CLI the tests use now refuses a schema the same way the real one does, so this can't pass the tests again. A failure with no output now names the CLI's exit code. New `npm run agent -- --check` runs the installed CLI with the agent's exact arguments, a made-up stock and a model name that can't exist: a healthy CLI accepts every argument and stops at the model with no cost, so it's worth running after each Claude CLI update. 10 new tests; a mutation check caught 10 of 10 planted bugs.
- **A cancelled price fetch blocked the agent for the rest of the month.** Its record stayed "running" with an unknown cost, which stops every agent run, and `npm run agent -- --settle-ingest` refused it. That command now also closes a run that was cut off, once it's 45 minutes old, with the cost you enter. A worker stopped in the middle of a refresh left the same block.
- **The worker didn't start from its scheduled task.** The Windows alerts change gave `scripts/worker-service.ps1` an option whose default used `$PSScriptRoot`, which Windows PowerShell 5.1 leaves empty there when a script is run with `-File`. The script failed before its first log line, so `npm run worker:task -- -Start` said "Started" with nothing running, and the worker wouldn't have started at sign-in either. Found on 2026-12-22 while checking the first deploy that included it. The script had no automated tests; it now has 9, which run it with the options the task passes (5 need Windows, so GitHub's Linux checks skip them), and 6 fail on the old version. No migration.
- **The agent ignored most of the prices fetched for it.** Right before a scheduled run the worker fetches fresh quotes, but the run was timed from before that fetch, so any quote stamped a second or two later counted as from the future and an older one was used instead. In the 2026-12-21 midday run, AMD, MU and SPY were priced about 13 minutes old and META seconds old; a morning run could have used prices half an hour old. The run is now timed from when the fetch finishes. If its slot ends during the fetch (midday arrives, or the market closes), it isn't started late; the next slot starts as usual. No pick had been saved, so no result is affected. 14 new tests, 11 of which fail on the old code. No migration.
- ARCHITECTURE.md said the agent could use read-only Robinhood tools. It can't: its only tools are the four read-only Dawn tools, which read Dawn's database.

### Security

- Prisma's copy of `mysql2` moves from 3.24.4 to 3.25.0 through an override in `package.json`, fixing a high-severity SQL injection bug published 2026-12-21 (GHSA-f763-mv98-7rv9). Dawn uses SQLite and never imports `mysql2`, so it wasn't exposed, but `npm audit` would have failed CI. npm's own suggested fix was a downgrade to Prisma 6.

## [0.5.1] - 2026-12-19

Work between phases 4 and 5: account safety, research tooling, keeping the worker running, and development practices. Nothing here places orders.

### Added

- **Research list and the `trend-v1` cross-check.** `npm run research:fetch` fetches 5 years of daily bars for `universe-v1`, the 50 largest US stocks by market value, leaving out the 10 already examined. They're used only to test rules: they stay off the watchlist, and the screener, agent, Markets and the worker never use them. `npm run research` then runs the check pre-registered in docs/research/trend-v1-cross-check.md: `trend-v1` unchanged, all trades pooled with week-clustered intervals, against 200 random-entry runs with the same exits and against SPY. These fetches are recorded as research history, so they never count as the worker's daily bars run. `backtest()`'s trade loop is now `simulate()`, with the same results, so research runs can reuse precomputed signals. The first run (2026-12-19, 2,425 trades) found no edge: +0.20% per trade against +0.38% for random entries at their 95th percentile, and 0.20% behind SPY. `research:fetch` prints each run as it finishes.
- A draft `validation-v2` protocol (docs/research/validation-v2.md). The first real-data run showed `validation-v1` can't pass any symbol: one symbol makes about 10 test trades a year, short of its 20 minimum, and it gates on the target-hit rate rather than the return. v2 pools trades across a fixed list of symbols, gates on mean net return after costs, and is measured only on signals after it's frozen. It's a draft: nothing uses it yet.
- **Unknown-order check.** Each portfolio refresh now also reads the agentic account's equity orders and Robinhood's trade approvals setting, in the same Claude CLI run. Any order Dawn didn't place shows as a red alert at the top of Today until you mark it seen, and the worker log prints an ALERT line. Dawn places no orders before phase 5 and you don't trade by hand there, so any such order is worth checking. The health panel's new Orders line shows the approvals setting. The demo shows one made-up example. It adds a migration: back up, then run `node node_modules/prisma/build/index.js migrate deploy`.
- `npm run lock:managed` builds an optional managed-settings lock: an admin-only Claude Code settings file denying the 40 Robinhood tools Dawn never uses, which no user or project setting can lift. The probe checks it's installed, current, and in effect without your user settings.
- `npm run refresh` refreshes quotes and the portfolio once, now, whatever the worker's schedule says, in one Claude CLI run. It runs the unknown-order check too and prints the same ALERT line, so you can check the account on a weekend, when the worker doesn't refresh.
- README "If something looks wrong": what to do, in order, if an order shows up that you don't recognize.
- Property tests (`tests/properties.test.ts`, with `fast-check`, which was already installed through Prisma and is now pinned as a direct dev dependency). Hundreds of generated inputs per rule check that the cash reserve is never spendable, that billing cycles always contain today and land on the right day, that ET times survive daylight saving, that backtest fills follow the documented rules (one position at a time, stops filling at the worse of the stop and a gapped open), that real dollar figures and tokens are always caught and never printed, and that a deny list missing even one tool is never called complete. Each was checked by planting a bug and confirming the test fails.
- `docs/research/TEMPLATE.md`: a pre-registration template for any research that could change a rule, prompt, gate or symbol list. The question, data, method and pass mark are written and pushed before the data is fetched, so the result can't be steered. The PR template asks for it, and for a passing `npm run audit:all`.
- **Worker watchdog.** The worker writes a heartbeat next to the database every minute. Today's health panel starts with a Worker line, and a red alert shows when the worker stops responding without being stopped (a crash, or the PC slept or restarted) or a job runs over 30 minutes. Before, a stopped worker went unnoticed over a weekend, since weekend prices may be days old. `npm run worker:task -- -Install` keeps it running without a window: a Windows scheduled task for your account only starts it after sign-in and again after a crash, with logs in `logs/worker.log` next to the database. A second worker started while one runs now exits cleanly (code 0) instead of as an error.
- ARCHITECTURE.md designs how the phase 6 exe keeps the worker running in place of the scheduled task: an opt-in "Start Dawn when I sign in" switch, crash restarts with the same limits, a clean stop from the tray, and tray notifications from the heartbeat. Windows and security settings stay manual.
- `npm run audit:all` runs the whole audit in one command and prints one table: the quality checks, then privacy and security in the repo and on this PC (Codex's sandbox access, every Robinhood deny rule by name, where Robinhood is registered for Claude and Codex, network listeners, BitLocker and more). It's read-only and writes nothing; `-- --quick` skips the quality checks. The sensitive check gains a `--worktree` mode for it, covering uncommitted changes and new files without staging anything.
- `npm run audit:privacy` checks that nothing private is visible to other people: every commit on every branch and tag, and everything GitHub shows outside git (PR, issue, comment and release text, secret-scanning alerts, CI artifacts), with the same rules as the sensitive check. Findings say where, never the value.
- A cash reserve for your Claude subscription, set in Settings > Cash reserve: $20 by default, with quick buttons for $20 (Pro) and $100 (Max), a billing day (the 20th), and how many days ahead to remind you. Every change is logged. Today shows the reserve and what's left to trade, or how far cash is short of it, and reminds you before the billing day to withdraw it in the Robinhood app. Dawn never moves money. From phase 5, the checklist will keep orders from spending it. It adds two tables: after pulling, back up and run `node node_modules/prisma/build/index.js migrate deploy`, or Today and Settings fail to load.
- A "This cycle's goal" panel on Today. It shows earnings for the billing cycle against the reserve, the days left, and the monthly return the goal needs on the current balance, and it says when that isn't realistic. Earnings count realized profit only, so they stay at $0 until phase 5 records trades.
- ARCHITECTURE.md designs the next step, "Earnings scoring and self-improvement". Picks are shown in dollars next to the baselines, and a champion/challenger loop lets a proposed prompt or rule change run in shadow and be promoted only with your approval. It's built after the validation gate decision.

### Changed

- docs/VERSIONING.md: a release between phases bumps the last number and can carry features that support the current phase, not only fixes. 0.6.0 stays reserved for phase 5.
- The pre-push hook now runs the typecheck and the full test suite too (about 10 to 30 seconds), after the sensitive check, so a failing test stops a push instead of failing CI in public. Tests get a 15-second limit on CI and 5 seconds locally, since CI's machines are slower.
- The Robinhood probe no longer saves its raw responses, which contain account data, unless you run it with `npm run probe:robinhood -- --save`.
- Each Claude CLI run that reads Robinhood is much lighter: it loads only the Robinhood server (no plugin servers or skills), sends a one-line system prompt instead of Claude Code's default, and hides the Robinhood tools Dawn doesn't use. A trivial run went from about 12,400 input tokens to about 965, and each run is capped at $0.05. If the CLI can't find your Robinhood sign-in this way, set `DAWN_BRIDGE_LEAN=false` in `.env` to go back to the old arguments.
- The research agent uses far fewer tokens per run (prompt version `suggestions-v2`, same wording as v1): its instructions now go in as the system prompt, replacing Claude Code's default on every turn, and price history comes back as compact columns, rounded to cents, 60 bars by default. One history call went from about 3,900 tokens to about 690. See docs/research/phase-4-agent.md.
- Far fewer Claude CLI runs for prices: quotes and the portfolio now refresh together in one run, every 15 minutes while the market is open and hourly otherwise, instead of separate runs every 5 and 15 minutes (30 and 60 outside market hours). Held symbols are quoted with the watchlist, so valuing positions no longer takes its own run. That's about 44 runs a weekday instead of about 200. A failing job waits 5, 10, 20, then 40 minutes, up to an hour, and when Robinhood isn't connected the other jobs in that tick are skipped rather than each failing in its own run. Right before each scheduled research run, the worker fetches fresh quotes so the agent prices candidates from seconds-old data.
- The README says how to run Dawn in the background: the worker, and `npm start` instead of `npm run dev` for the dashboard (about 140 MB against about 800 MB on the demo database).
- ARCHITECTURE.md records that phase 5 sizes orders in whole shares only, skipping a symbol when one share is over a limit; how the phase 6 exe keeps its background footprint small; and a new open question, Electron or Tauri for the shell.
- The worker uses much less memory and stays out of the way while it runs in the background. After a three-year backfill it holds about 130 MB, down from about 250 MB, plus about 60 MB less for the launcher. Prisma's query plan cache is off, because it kept every upserted bar's query in memory (about 70 MB after a backfill) with no speed benefit. `npm run worker` now starts it with `node --import tsx` instead of the tsx launcher process, and `node --import tsx worker/index.ts` also skips npm's process. It runs at below-normal priority, and so do the Claude CLI runs it starts.
- When the Claude CLI makes no Robinhood tool call at all, the worker log and Today's Broker check now say the `robinhood-trading` server is most likely not connected for the Dawn folder or needs signing in again, and how to check (`claude mcp list`, then `/mcp`). Before, they only said "No result for: …", which looked the same whatever the cause.
- The worker fetches history for a newly added symbol at its next tick, within a minute, instead of waiting for the next scheduled bar run after the close or the next morning. Only the new symbols are fetched, and each is asked for once per worker run unless the fetch fails, so a ticker Robinhood doesn't know isn't requested every few minutes.
- ARCHITECTURE.md's Security section lists the GitHub protections (secret scanning, push protection, Dependabot alerts, and required CI checks on `main`), and the README says phase 5 waits for a few weeks of phase 4 scores.

### Fixed

- `npm run worker:task` no longer mistakes a lock file left by a crashed or killed worker for a running one. Before, `-Install` refused until you deleted `data/worker.lock` by hand, and `-Stop` waited four minutes for a worker that wasn't there. It now checks that the lock's process is alive and is node, and the status line says when a lock is stale.
- A test run no longer leaves an empty `dawn-test-*` folder behind when Windows holds the template database for a moment after the run.
- Robinhood added a `get_crypto_tax_lots` tool; it's now on Dawn's hidden list, so lean runs don't send its definition.
- The Robinhood probe explores again in lean mode. Exploration runs now show the model results up to about 4,000 tokens (fixed-call fetches keep results out of its view at 100), so it can see the account list and go on to the portfolio and positions; they also get their own system prompt instead of the one for fixed calls. It also says order tools are hidden by your Claude deny rules, as intended, instead of calling them missing.

### Security

- `.codex/` is git-ignored and the sensitive check blocks it. Codex can copy Claude Code's servers, Robinhood included, into its own settings, where none of Claude's deny rules apply. ARCHITECTURE.md says to remove that entry if it appears.
- The sensitive check and `npm run audit:privacy` now compare against the dollar figures in the database `DATABASE_URL` names, even when it lives outside the repo folder. Before, they only looked for `dawn.db` in the repo, so moving the database quietly turned that part of the check off.
- Decided how phase 5 orders go out without Robinhood's per-order phone approval, so exits stay automatic: Robinhood's trade approvals stay on until the phase 5 executor goes live, then off. ARCHITECTURE.md adds what replaces them: a price collar and a 10-minute throttle in the checklist, hard ceilings from `.env` that no setting can exceed, a kill switch that also cancels Dawn's unfilled entries and turns on by itself on an unknown order or anything unexpected in an order run, handling for orders Robinhood still holds for approval, and no orders while the approvals reading is over a day old. The research behind it (Robinhood's agent controls, where the Claude CLI keeps the sign-in, SEC Rule 15c3-5 and FIA practice) is in docs/research/unattended-orders.md.
- Robinhood's order, account-changing, and banking tools are now denied in every Claude chat on the machine through the Claude user settings, and the Robinhood server is registered for the Dawn folder only. Before, any chat in the Dawn or home folder could see `place_equity_order`. Dawn's worker uses read tools only, so it's unaffected. ARCHITECTURE.md's Security section describes this and the disk encryption Dawn's data needs.
- `npm audit --audit-level=high` now runs in CI, so a known high or critical vulnerability in a dependency fails the build.
- Prisma's copy of `effect` is overridden from 3.20.0 to 3.22.6, which fixes a high-severity ReDoS (GHSA-7589-6fvf-x4pw) and leaves `npm audit` with no findings. It only reached the Prisma command-line tool, never the app.
- Dependabot now opens weekly update pull requests for npm packages and GitHub Actions. It skips `@types/node` majors (Dawn runs on Node 24) and TypeScript 7 (typescript-eslint doesn't support it yet).
- CI's GitHub Actions are updated: `actions/checkout` 7.0.1, `actions/setup-node` 7.2.0 and `gitleaks-action` 3.0.0, which run on Node 24 instead of the retiring Node 20. Nine minor and patch npm updates and `dotenv` 18 are in too.
- GitHub Actions in CI are pinned to commit SHAs instead of version tags, so a moved tag can't change what runs.
- Next.js (and its ESLint config) is updated from 16.5.0 to 16.5.2, which fixes the advisories published on 2026-12-15. None of them applied to Dawn as configured: the build folder isn't publicly served, the proxy's matcher has no query conditions and every Server Action checks the session itself, and the app isn't hosted on Vercel. Updated anyway to stay on a supported patch.

## [0.5.0] - 2026-12-05

Phase 4: a read-only research agent that suggests up to three ideas from the symbols that passed the screen, scored at 1, 5 and 20 sessions against top-score and random baselines. Off by default, budget-capped, and unable to place orders.

### Added

- Phase 4 research agent: versioned strict output, eligible-candidate validation, audited runs, atomic suggestion/baseline groups, reproducible random seeds, and abstention.
- A read-only Dawn MCP server using the official SDK and read-only SQLite. Claude runs with only its four scoped tools, no shell/file/web tools, strict MCP configuration, and a gate hook.
- A suggestions-only Inbox and Agent dashboard with runs, cost/reservations, baseline comparisons, and pending/scored horizons.
- Monthly agent admission budget, per-run reservations and CLI caps, concurrent-run exclusion, conservative unknown-cost handling, and explicit recovery/usage settlement commands.
- Worker research scheduling and idempotent 1/5/20-session scoring versus SPY, with SPY benchmark ingest and backfill for new symbols.
- Explicit fictional agent/demo benchmark fixtures, plus model-free unit, process-level gate, MCP protocol and read-only persistence tests.

### Fixed

- A symbol with invalid bars is now marked `invalid-bars` and blocked on its own. Before, it failed the whole screen run and the worker retried it every 30 seconds.
- A scheduled agent slot that finds another run in progress stays open for the next tick instead of being used up by a "skipped" entry.
- The worker logs why agent research maintenance failed, and the comments in `src/lib/env.ts` sit above the right variables.

## [0.4.0] - 2026-12-05

Phase 3: deterministic screening and backtesting, with stored research snapshots, replay, and a Screener validated through automated tests and manual demo testing.

### Added

- Phase 3 screen and backtest: versioned SMA, Wilder RSI, ATR and prior-volume rules, shared ATR stops and targets, next-open entries, gap-aware exits, conservative stop-first daily bars, holding limits, and estimated round-trip costs.
- Separate in-sample and retrospective holdout results, Wilson hit-rate ranges, minimum-sample and positive-return gates. Pending outcomes never count as closed trades; training outcomes never cross the holdout cutoff.
- Stored screen snapshots with their settings, input fingerprints, rule details, and individual trade outcomes; deterministic replay over currently stored history (`npm run screen -- --as-of YYYY-MM-DD`).
- Screener page with run history, screen/gate counts, expandable rules, historical results, and an on-demand run button. Worker refresh and demo seed include screens.
- A preregistered validation note for experimental trend-v1/validation-v1, plus tests of fills, costs, future-data isolation, replay, and persistence. No version is adopted for trading.
- GitHub feature/bug issue templates, a PR template, contribution workflow, and phase 3 tracking drafts.

### Changed

- The first Screener uses a semantic HTML table. TanStack Table is deferred until interactive sorting and filtering need it.

### Fixed

- Screener now tracks the active live snapshot separately from creation order, so restoring an earlier watchlist or bar revision selects its cached result and the worker stops repeating the same run. Replay stays separate.
- Run screen opens the exact returned run even when launched while viewing history; the stored-run dropdown resets to match the displayed result.
- Added an additive ScreenState migration that preserves the existing live selection on upgrade; research snapshots remain deduplicated.
- Windows test databases are created before Prisma's migration probe, with normalized SQLite URL separators.
- CI: the demo seed test no longer times out on GitHub's runners, which failed the checks for the 0.3.0 release commit and tag. The released code was unaffected.

## [0.3.0] - 2026-12-04

Phase 2: the dashboard. Today, Markets, and Positions read the data phase 1 collects, every other screen has its place, and a demo mode shows it all without a broker account. Also local request checks for the app and a sensitive-content check on every commit and push.

### Added

- App shell: a header with the logo, the market session, auto-trading status, and the kill switch's place, and a floating dock that hides itself after a moment and comes back at the bottom edge or on keyboard focus. Every screen has a route; screens later phases fill say which phase.
- Today: account value with today's change and a 30-day line, a health panel (prices, broker, backup, restore check), this month's Claude spend, open positions, and recent activity with repeated refreshes grouped.
- Markets: the watchlist with price, day change, and a 30-day line per symbol, a candle chart with volume (TradingView Lightweight Charts) that follows the theme, and adding and removing symbols.
- Positions: the latest portfolio with price, weight, and unrealized P/L for each position.
- Settings: appearance (theme, mode, and logo colors); the other sections say which phase adds them.
- Demo mode (`npm run demo`): a separate database of made-up companies with generated prices, run through the real ingest, backup, and restore check, served on port 3001 with a "Demo data" banner on every screen.

### Security

- Local request checks before every page and Server Action (`src/proxy.ts`): the Host must be this computer, and changes need a matching Origin, a same-origin fetch, and a per-process session cookie (HttpOnly, SameSite=Strict). Each Server Action checks the session again and validates its input.
- Pages can't be framed, aren't MIME-sniffed, and send no referrer to other sites.
- A sensitive-content check runs before every commit and push (git hooks, turned on by `npm install`) and over all history in CI. It blocks env and database files, credentials, personal details, and real account data found on this machine, without printing what it found. All earlier commits pass it.

## [0.2.0] - 2026-12-04

Phase 1: market data, read from Robinhood through the local Claude CLI, with nightly backups. Also the Dawn name, logo, and themes, and the plans for the screens, auto-trading, and trading hours.

### Added

- Versioning rules (`docs/VERSIONING.md`), this changelog, and a CI check that keeps them in step with `package.json`.
- Dawn logo, app icon, and favicon (`design/brand/`), and a `DawnLogo` component that takes its colors from the active theme.
- Four color themes (Honey harbor, Marigold graphite, Peach and plum, Dusk salmon), each with light, dark, and system modes. The choice is saved in the browser and applied before first paint.
- shadcn/ui components on Radix (Button, Card, Select), colored by the active Dawn theme; the theme switcher and sample card use them.
- Logo colors can be chosen separately from the app theme: match the theme, any of the four theme palettes, or monochrome. Saved in the browser and applied before first paint like the theme.
- Screen design plan (`docs/DESIGN.md`).
- A short note in the README on why the app is called Dawn.
- Market data tables: daily bars, quotes, portfolio snapshots with positions, and an ingest run log.
- Market data ingest behind a provider interface, with validation of every row, idempotent writes, and a seeded fake provider for tests and demo mode.
- CLI bridge to the Robinhood MCP through the local Claude CLI: hooks allow only the exact planned tool calls and record the raw results, so the model only relays.
- Robinhood probe (`npm run probe:robinhood`): checks the CLI setup, lists the server's tools, and learns response shapes from read-only calls.
- Background worker (`npm run worker`) that refreshes quotes, the portfolio, and daily bars on a schedule, one instance at a time.
- Robinhood market data provider: parses accounts, portfolio, positions, quotes, and daily history from the probe's recorded shapes, and finds the agentic account by Robinhood's own flag. The worker now uses it by default.
- Each ingest run records its Claude cost.
- Watchlist command (`npm run watchlist`) to add, remove, and list symbols.
- Nightly database backups outside the repo, keeping 30, and a weekly check that restores the newest one and reads it back (`npm run backup` to do either by hand).
- A second daily bar refresh at 8 AM ET, because Robinhood publishes a day's bar after the evening.

### Changed

- Project renamed from StockDash to Dawn; the repository is now `dawn-trader` and the local database file is `dawn.db`.
- Architecture plan: the backtest gate now uses the low end of the hit rate's confidence range, after costs, with a holdout period; agent picks are scored against top-score and random baselines. Added a stats and tax page, nightly backups, notifications, replay, demo mode, a monthly Claude budget, property-based checklist tests, and a research process.
- Architecture plan: optional auto-trading, off by default, lets checklist-approved entries go out without your approval, with its own tighter limits, a track-record requirement, and an automatic switch-off after losses.
- Quotes and the portfolio refresh less often outside regular hours (every 30 and 60 minutes), since each refresh costs Claude usage.
- Bridge runs keep results out of the model's context by having the CLI save them to files, which the recorder reads; a call the model skips is retried once.
- Architecture plan: all Robinhood access goes through the local Claude CLI; the MCP tool inventory is filled in from Robinhood's documentation, and open questions 2 and 3 are settled.
- Architecture plan: trading hours come from the broker. Entries only in sessions you enable (regular hours by default), exits in every session, and loss and order limits counted over a rolling 24 hours.

### Security

- Bridge runs fail closed: a tool call the gate didn't approve discards the whole run, order tools are refused until the phase 5 executor exists, and banking tools are on no list.
- Bridge runs turn off every built-in CLI tool and don't save transcripts. The recorder reads a saved result only if it is the CLI's own file for that tool inside the Claude config folder.
- The probe prints only response shapes and date ranges, redacts account fields, and saves raw responses to the git-ignored `data/` folder.
- Security plan for a local-only, unsigned app in `ARCHITECTURE.md`: localhost request checks, PIN-protected approvals and limit raises, a tamper-evident audit trail, secrets in the OS credential store, Electron hardening, and signed release tags in place of code signing.

## [0.1.0] - 2026-12-04

Phase 0: setup.

### Added

- Next.js 16 and TypeScript app scaffold, listening on localhost only.
- Prisma 7 with SQLite, an initial migration, and a `Symbol` table.
- Startup validation of environment variables with zod, with tests.
- Vitest test runner.
- CI on every push: typecheck, lint, tests, production build, and a gitleaks secret scan.
- `ARCHITECTURE.md` describing the design and build plan.

[Unreleased]: https://github.com/Billyye4/dawn-trader/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/Billyye4/dawn-trader/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Billyye4/dawn-trader/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Billyye4/dawn-trader/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Billyye4/dawn-trader/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Billyye4/dawn-trader/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Billyye4/dawn-trader/releases/tag/v0.1.0
