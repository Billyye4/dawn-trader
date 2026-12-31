# Orders without Robinhood's trade approvals

Recorded 2026-12-19, before phase 5. It covers what replaces Robinhood's per-order phone confirmation once Dawn places orders on its own.

## Decision

Robinhood's **Trade approvals** setting for the MCP account stays **on** until the phase 5 executor goes live, then goes **off**. With it on, every order would wait for a tap in the Robinhood app. That breaks automatic exits ("a stop that waits for a human is not a stop") and makes auto-trading manual. The measures below take its place.

## What Robinhood provides

From Robinhood's help pages, newsroom and engineering blog (sources below):

- **A dedicated account.** An external agent trades only in its own MCP account. It can read your other accounts but not trade in them, and it can't move money. Only you can fund the account, in the app, so its balance is the most that can be lost through the agent connection.
- **Approvals are all-or-nothing.** They can't be limited to buys, to orders over an amount, or to order types. They're off by default for MCP accounts. Even with them off, "certain trades may still require your approval". The pages don't say which trades, or what status such an order shows.
- **Alerts.** Robinhood sends a push notification for every trade an agent makes, and every order appears under Activity.
- **Revoking.** You can disconnect the agent in the app at any time. Orders already placed are not reversed, and the pages don't say whether open orders are cancelled.
- **No limits you can set** for the agent: no per-order or daily trading limits, no symbol lists, no order-type limits. Robinhood's own kill switches and rate limits are internal. Every limit on Dawn's orders has to live in Dawn.

## Where the Robinhood sign-in lives

From the Claude Code docs:

- **Storage.** On Windows, Claude Code keeps sign-ins in `%USERPROFILE%\.claude\.credentials.json` as plain JSON. Only your user folder's permissions protect it: your account, SYSTEM and Administrators, checked on this machine by name and permissions only. macOS uses the Keychain instead.
- **Refresh.** Tokens refresh automatically, so a copied sign-in keeps working until it's revoked.
- **Revoking.** `claude mcp remove` deletes the local copy without revoking it at the server. `claude mcp logout <name>` asks the server to revoke it, where the server supports that. Disconnecting the agent in the Robinhood app is the revoke you can rely on.

**What follows:** any program running as you can read that file and call Robinhood directly, without Claude, so Claude's deny rules and hooks never see it. The defenses are:
- the account's small balance;
- noticing orders quickly: Robinhood's alerts and Dawn's unknown-order check;
- revoking fast;
- full-disk encryption, against theft of the drive.

## Industry practice for automated orders

- **SEC Rule 15c3-5** (brokers with market access) requires controls that reject orders outside set price or size limits, order by order or over a short period, and that reject duplicate orders.
- **The FIA's guidance for automated trading** lists:
  - maximum order size;
  - price collars and data reasonability checks;
  - throttles on repeated orders;
  - a kill switch that stops trading and cancels resting orders.

Dawn already has several of these: a per-order maximum, order-count limits, idempotency keys and a kill switch. The additions below fill the rest.

## Measures

**Built now (phase 4, read-only):**
1. **Unknown-order check.** Each portfolio refresh also reads the agentic account's equity orders. Any order Dawn didn't place shows as a red banner on Today until you mark it seen. You never trade by hand in this account (confirmed 2026-12-19), so any such order is treated as an incident. The same check turns on the kill switch and shows a Windows alert (built 2026-12-21), and turns off auto-trading once that exists.
2. **Approval setting shown.** Each refresh also reads Robinhood's trade approval setting, so Today shows whether Robinhood holds orders for you.
3. **Managed-settings lock** (optional, `npm run lock:managed`). This is an admin-only Claude Code settings file that denies the 40 Robinhood tools Dawn never uses: other order types, approval decisions, watchlist, alert, scanner and chart changes, and banking reads. Nothing a user, a project or a command-line flag sets can lift it. It doesn't cover equity orders, which phase 5 needs, and it doesn't stop a stolen sign-in used without Claude. The probe checks that it's installed, current, and in effect on its own.

**Designed for phase 5** (see ARCHITECTURE.md):
4. The kill switch also cancels Dawn's own unfilled entry orders (built 2026-12-22, against a pretend broker). Exits keep running, and a separate "Halt everything" stops them too (built 2026-12-22). It turns on by itself on an unknown order (built), a gate denial in an order run, a result the gate never claimed, a broker preview that differs from the approved order (built), or an order of Dawn's own that it can't find, read or cancel (built).
5. A price collar: an order's limit price must be within a set percentage of the last trade, for entries and exits.
6. A short-window throttle: at most a set number of orders in 10 minutes, on top of the 24-hour count.
7. Hard ceilings from `.env`, read once at startup, that no setting in the app can exceed: maximum order value and maximum daily order value.
8. ~~Orders Robinhood still holds for approval show as "Waiting for your approval in Robinhood".~~ Changed 2026-12-25: Robinhood's preview says when an order needs your approval, so Dawn doesn't send it and says why. Nothing is left waiting in the app. A warning in the preview is handled the same way. The cost: a sale that needs your approval isn't waiting on your phone; you get an alert and act yourself.
9. Dawn won't submit orders while its reading of the approval setting is more than a day old. (Built stricter: the setting is read again right before each order, and nothing is sent if it can't be.)

**Your steps:**
- Turn on BitLocker.
- Keep the agentic account funded only to its target, with no recurring or instant deposits.
- Follow the incident steps in the README if anything looks wrong.

## Two things learned on 2026-12-25

- **A stop lasts only for the day unless told otherwise.** Robinhood's order tool uses `gfd` when nothing is given. Dawn always sends `gtc` for a stop, and turns the kill switch on if the order list says a stop would end today.
- **A skipped call can be proven.** Claude sometimes doesn't make a call it was asked for. Dawn writes a new order only when three signs agree that nothing was sent; any doubt counts as "it may have gone out" (ARCHITECTURE.md, "Broker access").

What still has to be seen on a real order is listed in ARCHITECTURE.md, "Before a real order". Since 2026-12-30 `npm run order:preview` can show part of it, Robinhood's preview, without placing an order.

## Learned from the first real previews, 2026-12-31

- **A preview without a warning isn't a yes.** A stop for a stock the account doesn't hold came back with none.
- **A preview doesn't say how long an order lasts.** Only the order list can confirm that a stop stays until cancelled.
- **Robinhood's answers contain instructions for Claude,** including to place an order at once when it needs your approval and has no warning. In Dawn, code decides what is sent, and that text changes nothing. For any other Claude session on this PC, the deny rules for placing and cancelling are what stops it, so they stay in place.

## Sources

- Robinhood:
  - [Trading with your agent](https://robinhood.com/us/en/support/articles/trading-with-your-agent/)
  - [Robinhood Agents overview](https://robinhood.com/us/en/support/articles/robinhood-agents-overview/)
  - [Robinhood is Now Open to Agents](https://robinhood.com/newsroom/robinhood-is-now-open-to-agents/)
  - [The Day We Let Agents Trade](https://robinhood.com/us/en/careers/tech-blog/the-day-we-let-agents-trade/)
  - [Device monitoring](https://robinhood.com/us/en/support/articles/device-monitoring/)
- Claude Code docs: [Authentication](https://code.claude.com/docs/en/authentication), [MCP](https://code.claude.com/docs/en/mcp), [Permissions](https://code.claude.com/docs/en/permissions), [Managed settings](https://code.claude.com/docs/en/managed-settings).
- Industry practice:
  - [SEC Rule 15c3-5](https://www.ecfr.gov/current/title-17/chapter-II/part-240/subject-group-ECFRc8401dcba174f73/section-240.15c3-5)
  - [FINRA on market access controls](https://www.finra.org/rules-guidance/guidance/reports/2017-report-exam-findings/market-access-controls)
  - [FIA, Best Practices for Automated Trading Risk Controls and System Safeguards (2024)](https://fia.org/sites/default/files/2024-07/FIA_WP_AUTOMATED%20TRADING%20RISK%20CONTROLS_FINAL_0.pdf)
