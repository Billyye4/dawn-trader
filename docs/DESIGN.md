# Dawn screen design

Status: draft, 2026-12-04; updated 2026-12-05. Screens, navigation, key flows, and visual rules for the dashboard. Built so far (0.3.0): the header, the dock, Today (without risk usage), Markets (without scores and chart markers), Positions (without stops, targets, and orders), and Settings > Appearance. Phase 3 (0.4.0) also fills Screener with stored runs, rule details, and both historical backtest periods. Phase 4 (0.5.0) fills Inbox with agent suggestions only (no approve or reject yet) and Agent with runs, spend against the budget, and picks against the baselines. Since then, Today shows the cash reserve under the cash line, a reminder before the billing day, and a "This cycle's goal" panel; Settings has a Cash reserve panel. Today also shows a red alert at the top, above the account value, for any order in the agentic account that Dawn didn't place, with a "mark as seen" button, and the health panel has an Orders line with Robinhood's trade approvals setting. The health panel starts with a Worker line (running, stopped, or never run against this database), and a red alert at the top says when the worker stopped responding without being stopped, or a job looks stuck. Today's activity list shows research history fetches as "Research history refreshed", and the weekday earnings calendar fetch as "Earnings calendar refreshed". Inbox shows a checklist dry run on each agent suggestion (17 rules, including the earnings date, day trades and stock themes): the order it would size or the rule that blocks it, every rule with a mark (passed, assumed, failed, not reached), and a summary of how often each rule blocks. Settings has a Risk limits panel (2026-12-21): every limit grouped by kind with its default and a Default button, its use now where Dawn can measure it, pending raises with a Cancel button, the `.env` ceilings, the last 10 changes, and setting or changing the PIN. The PIN field appears only when a change is riskier. Agent splits "Agent versus baselines" into Gated and Research mode (failed the gate), each with its runs, picks, abstentions and skips, and labels each run's mode; Inbox labels a research-mode pick with the gate failure in plain words (2026-12-21). Agent has an "In dollars (pretend money)" panel (2026-12-21): for each mode, what a pretend amount in every pick would have made this cycle, in all, and on average, for the agent, both baselines and SPY, with the number of picks and how much that number can say. Today shows this cycle's figures under the goal, and Settings has a Dollar scoring panel for the amount. The kill switch in the header works (2026-12-21): it opens a note with "Stop now", reads "Stopped" while it's on, and links to Settings, whose Kill switch panel turns it off with the PIN and lists the last 10 changes. Today shows a red alert with when and why, Agent turns its run button off, and Inbox notes that the dry run still assumes it's off. Settings has a Notifications panel: which Windows alerts are on, a test button, and the last 5 alerts with why any wasn't shown. Inbox has its Waiting, Blocked and History tabs (2026-12-21): a gated pick shows the exact order with Approve (a dialog with the order and the PIN), Reject with a note, and Withdraw; a research-mode pick shows Yes and No for practice; each shows the time left. It's a single list for now, without the chart or backtest beside it. Today has Needs you, the dock's Inbox icon its dot, and Agent a "Your practice answers" panel. Inbox and Positions also show orders (2026-12-22): the status and time left, why an approved one wasn't sent, and each order's history. Positions shows each stock's stop and target with a bar between them, days held and what the exit monitor is doing, and says when Dawn didn't buy a stock. Only the demo can send any, to a pretend broker. Picks is new (2026-12-22): a form to log a stock you chose, how the picks are doing, and the list with a sale or withdrawal on each open one. Today's "Dawn's Claude use" panel shows tokens and their value for 5 hours, 7 days and the month (2026-12-23). The remaining future screens are placeholders naming their phase. The colors and logo are in [design/brand/README.md](../design/brand/README.md); what each screen does underneath is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## Principles

- **The morning check-in takes under two minutes.** Open the app, see what changed overnight, answer any approvals, close it.
- **Every number explains itself.** A score links to the rules behind it, a blocked proposal names the rule that blocked it, and a backtest number says it is in-sample.
- **Safer is always one click.** The kill switch is on every screen and needs no PIN. Riskier actions (approving an entry, raising a limit, turning auto-trading on, turning the kill switch off) need a PIN, show exactly what will happen, and the last three wait for the next regular-session open.
- **Calm, not a trading terminal.** No flashing prices, no streaming tickers. Data refreshes quietly and shows its age.

## Layout

No sidebar. The page uses the full width, with a slim header at the top and a floating dock at the bottom.

**Header, on every screen:**

- The Dawn logo, which goes to Today.
- Session: "Regular hours · until 4:00 PM ET", or the extended or overnight session. Hours come from the broker; until there is a tool for them, the pill works from the clock and the NYSE's published holidays and early closes, and names no extended session. On a holiday it says "Closed for Christmas Day · opens Monday 9:30 AM ET".
- Auto-trading status: off, on, or "on from" a time.
- Claude plan usage: two small bars, "5h" and "Week", with their percentages; on a phone, one icon with the higher one. A click opens when each resets, when it was read, and Dawn's own tokens. From 80% a bar turns the loss color; an old reading is dimmed; a missing one shows a dash, never a guess (built 2026-12-23).
- The kill switch, a small red power button on the right. When it's on, it's wider, red and reads "Stopped" on every screen, and Today says when and why (built 2026-12-21).
- Under the header, on every screen, a notice while the worker is off (built 2026-12-27): red when it ended by itself or is stuck, plain when you stopped it or it never ran. It gives a fixed time and the command to start it, and goes away by itself. Nothing shows while the worker runs, weekends included.

**Dock:** a floating, rounded bar of icons centered at the bottom. The current screen shows its label; the others show a tooltip on hover. The dock slides away a couple of seconds after the pointer leaves it, and comes back when the pointer reaches the bottom edge or the keyboard focus moves into it. A small handle marks where it is while hidden. A dot on the Inbox icon means something is waiting.

| Dock item | Screen |
|---|---|
| Today | Home: what changed and what needs you |
| Inbox | Proposals waiting for approval |
| Picks | Stocks you chose yourself, and how they did against SPY |
| Markets | Watchlist and charts |
| Screener | Every symbol from the latest run, and why it passed or failed |
| Positions | Open positions, their stops and targets, and orders |
| Stats | Performance and tax estimates |
| Agent | Agent picks against the baselines, runs, and spend |
| Audit | Every approval, check, order, and limit change |
| Settings | Appearance, auto-trading, trading hours, risk limits, notifications, backups |

## Screens

### Today

- Account value, with a line over 1D, 1W, 1M, YTD, 5Y or All and the change over that span in dollars, "including any money you moved in or out" (built 2026-12-23), and today's change; today's realized P/L.
- **Needs you:** proposals waiting, each with time left before it expires.
- **Since you last looked:** a timeline of screen runs (40 screened, 3 passed), agent runs (1 proposal, $0.21), fills, exits, and blocks.
- Risk usage: today's loss and order count against their limits.
- Health: last data refresh, agent run, backup, and broker connection.

### Inbox

A list of proposals on the left and the selected one on the right.

- **Waiting**, **Blocked**, and **History** tabs.
- The detail shows:
  - a chart with entry, stop, and target lines;
  - the agent's thesis and risks;
  - the computed order: shares, limit price, stop, target, dollars at risk, share of equity;
  - the checklist, every rule with a pass mark;
  - warnings, such as a wash sale;
  - the backtest: hit-rate range and sample count, labeled in-sample, next to the holdout result;
  - time left before it expires.
- **Approve** opens a confirm dialog that repeats the exact order and asks for the PIN. **Reject** takes an optional note.
- A blocked proposal shows the failed rule and its detail, for example "Order value $612 is over the $500 maximum".

### Picks

Built 2026-12-22. Nothing is bought or sold here, so it needs no PIN.

- **Log a pick:** symbol, reason, a note on why and what could go wrong, and whether you really bought it. A refused pick keeps what you typed and says why.
- **How they're doing:** one sentence with the verdict or how far off it is, then the averages against SPY and similar stocks, for all picks, bought ones, ideas and each reason. Your sales show how the stock did while you held it and in the month after.
- **Your picks:** newest first, each with its note, its score or the day it's on, and the stocks it's compared with. An open one takes a sale with a reason, and "Logged by mistake" until that day's close. A withdrawn pick stays in the list.

### Markets

- Watchlist table: symbol, last price, day change, score, and a small 30-day line.
- Adding symbols: up to 50 in all. A stock held back for a research test is refused with the reason, next to anything else the request added or skipped (built 2026-12-22).
- Selecting a symbol shows its chart: daily or weekly candles over 1M, 3M, 6M, 1Y or All, one day as 15-minute candles or a line, or the past week as 15-minute candles (weekly, All and the 1D line built 2026-12-23, 1D candles 2026-12-24, 1W 2026-12-25), stop and target lines for open positions, and markers where proposals and fills happened.

### Screener

Released in 0.4.0: a native run picker, three-stage screen/gate funnel, semantic HTML table, expandable rules and indicators, and both historical period results. Proposed/approved counts join in later phases. The table also names pending observations and net costs; rule versions are explicitly experimental.

- Run picker, defaulting to the latest.
- Funnel: watchlist → passed screen → passed gate → proposed → approved.
- Table: symbol, score, result (passed, or the first failed rule), hit-rate range, samples, and holdout result.
- Selecting a row shows each rule's value against its threshold, and the stock's last earnings result up to the run's date, marked "for reading only" because no rule uses it (built 2026-12-22).

### Positions

- Open positions: shares, average cost, last price, unrealized P/L, stop, target, and a bar showing where the price sits between stop and target.
- Whether the broker holds a stop for the stock and at what price, or "No stop is held for this stock" and why. (Built 2026-12-25, with the pretend broker.)
- Orders: entries and exits with status (sending, open with the time left, filled, cancelled, refused), what happened to each, and a PIN form for one Dawn lost track of. (Built 2026-12-22, with the demo's pretend broker.)
- Exit monitor status: last check time, and for each stock what it's waiting for, including the date of its 20-day sale, or why a sale is held up. (Built 2026-12-22, the date 2026-12-23.)
- Stock splits: a line under the stock for each one since it was bought ("Split 2-for-1 on Dec 23: 2 shares became 4, and the stop moved from $19.00 to $9.50."), and a note for any part of a share left over, which is yours to sell in Robinhood. (Built 2026-12-23.)

### Stats

Two tabs.

- **Performance:**
  - Account value against SPY over time.
  - Totals: return, return against SPY, win rate, profit factor, maximum drawdown, AI cost, and P/L after AI cost.
  - Breakdowns by month, symbol, and rule-set version.
- **Taxes:**
  - Realized short-term and long-term gains.
  - Wash sales.
  - The set-aside estimate, with the rate you enter.
  - Lots.
  - The year-end check against the 1099-B.
  - A note at the top that these are estimates, not tax advice.

### Agent

- Runs: time, survivors in, proposals out, cost, status, and a link to the raw output.
- This month's Claude spend against the budget.
- Agent picks against the strongest-trend and random baselines, at 1, 5, and 20 days, and how many picks had more than one stock to choose from.

### Audit

- One chronological list of approvals, rejections, blocks, orders, and limit changes, filterable by type and symbol.
- Status of the hash chain: "Verified at startup, 1,204 entries".

### Settings

Four categories in a row of pills, like the Inbox's (built 2026-12-29): **General** (appearance, cash reserve, dollar scoring, what comes later), **Safety** (kill switch, PIN, notifications, backups), **Risk limits**, and **Stock themes**. Each has its own address (`/settings?tab=safety`), and an unknown one shows General.

- Risk limits and Stock themes are folded, one line per group. A group opens by itself when a change is waiting, a theme is over its limit, or a stock has no theme.
- A closed group stays in the form, and its line says "1 pending", "Not saved yet" or, in red, "Check a value", so nothing is hidden by folding it.
- Switching category drops unsaved changes, and with them any PIN you typed.

- **Appearance:** app theme, mode (system, light, dark), and logo colors, chosen separately from the theme (match theme, any theme palette, or monochrome), with a live preview.
- **Auto-trading:** status, the track record it needs, its own limits, and when it switches itself off. Turning it on needs the PIN and starts at the next regular-session open; turning it off is immediate.
- **Trading hours:** which sessions new entries may use. Regular hours are always on; extended and overnight are off by default. Exits run in every session.
- **Risk limits:** each limit with its current value and usage over the last 24 hours.
  - Lowering a limit is immediate.
  - Raising one needs the PIN and shows as pending until the next regular-session open.
  - Built: also the `.env` ceilings, recent changes, and the PIN (set, change; a forgotten one is cleared from the terminal).
- **Stock themes** (built 2026-12-29): watched and held stocks grouped by theme, each group with its share of the account, in red when it's over the limit.
  - Stocks with no theme come first, in red, because Dawn can't buy them.
  - Each stock has a dropdown. The PIN field appears only when a stock that has a theme is moved. A move shows as pending with a Cancel button.
  - Always "stock theme", never just "theme", because Appearance uses that word for colors.
- **Notifications:** which events notify; phone push off by default.
- **Backups and security:** last backup, last restore check, the audit chain, and changing the PIN.

## Key flows

### Morning check-in

1. A notification: "1 approval waiting".
2. Today shows the proposal under Needs you, with 1 h 40 m left.
3. Inbox: read the thesis, check the order and the checklist.
4. Approve. The dialog repeats the order; enter the PIN.
5. The checklist runs again with a fresh quote. If it still passes, the order is submitted. If not, nothing is sent, the inbox shows why, and Dawn tries again until the approval ends.
6. Positions shows the order as submitted, then filled.

### An exit fires

1. The exit monitor sees the stop or target crossed, or that it's near the close of trading day 20, and sends the exit. No approval is needed.
2. Notification: "Exit filled".
3. Today's timeline and Positions show it; Stats updates.

### Emergency stop

1. Kill switch in the header. One confirm, no PIN.
2. Agent runs, new entries, and auto-trading stop at once; exits keep running. The header reads "Stopped" everywhere.
3. "Halt everything" in the same menu also stops exits, with a warning that only a stop already held at the broker still protects a stock. (Built 2026-12-22, stops 2026-12-25; shown only where Dawn can sell, which is the demo for now.)
4. Turning the kill switch off needs the PIN.

### Raise a limit

1. Settings, Risk limits, edit the value.
2. The PIN is required, and the limit shows as pending until the next regular-session open.
3. The change is written to the audit log. (Built: the change log under Recent changes; the hash-chained audit log comes later in phase 5.)

### Turn on auto-trading

1. Settings, Auto-trading. The section shows the track record it needs and its own limits.
2. Turn on, then the PIN. It shows "On from" the next regular-session open, and can be cancelled until then without a PIN.
3. From then on, entries that pass the checklist and the auto-trading limits are sent without approval. Each one sends a notification and shows as "Auto" in the Inbox history and the audit log.
4. After the set number of losses in a row, or at the loss limit, it switches itself off and notifies you.

### Why was this blocked?

1. Inbox, Blocked tab: the failed rule and its detail.
2. A link to the audit entry, and to the limit in Settings.

## Visual rules

- Modern and calm: no table grids or boxed sidebars. Cards are soft, rounded panels (about 22 px corners) a shade lighter than the background, with a hairline border at most. Buttons, tabs, and status chips are pill-shaped.
- One big number per screen, in a light weight (account value, P/L, the selected price), with charts drawn as a line over a soft fade.
- Lists are rows with spacing and a round symbol badge, not ruled tables. Real tables are kept for dense data, such as the screener in the app.
- Numbers use tabular figures and are right-aligned in tables.
- Green and red appear only for gains and losses, and the danger actions (kill switch, halt everything). Every other color comes from the active theme.
- A gain or loss also shows its sign (+ or −), so color is never the only cue.
- Primary buttons use the theme accent; focus rings use the sun color.
- Times show the market's time zone (ET) when it matters, for example open, close, and expiry.
- Every table has an empty state that says why it's empty and what fills it.
- Demo mode shows a "Demo data" banner on every screen.
