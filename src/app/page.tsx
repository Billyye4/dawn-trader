import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { CalendarClock, ChartCandlestick, CircleAlert, CircleCheck, DatabaseBackup, FlaskConical, Layers, OctagonAlert, RefreshCw, ShieldCheck } from "lucide-react";
import { AreaLine } from "@/components/charts/AreaLine";
import { Empty, Panel, pnlClass } from "@/components/screen";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { canSendOrders } from "@/lib/execution/make-broker";
import { DOLLAR_SOURCE_LABEL, loadDollarScores, sampleNote, type DollarScores } from "@/lib/agent/dollars";
import { POLICIES } from "@/lib/agent/policy";
import { pretendLabel } from "@/lib/agent/pretend-amount";
import { readPretendCents } from "@/lib/agent/pretend-cookie";
import { loadDawnUse, type DawnUse, type SpanUse } from "@/lib/dashboard/claude-use";
import { placedBy, unexpectedOrders } from "@/lib/dashboard/orders";
import { accountSummary, health, latestPositions, recentActivity, type ActivityItem } from "@/lib/dashboard/today";
import { ago, compactTokens, cost, etLongDate, etWhen, money, signedMoney, signedPercent } from "@/lib/format";
import { approvalCeilings } from "@/lib/approvals/check";
import { timeLeft } from "@/lib/approvals/expiry";
import { loadWaiting, type InboxItem } from "@/lib/approvals/inbox";
import { exitsText, readKillSwitch, SOURCE_TEXT, type KillSwitch } from "@/lib/kill-switch";
import { cycleGoal, getReserve, reserveStatus, type CycleGoal, type ReserveStatus } from "@/lib/reserve";
import { heartbeatFileFor, readHeartbeat, workerState, type WorkerState } from "@/lib/worker/heartbeat";
import { etParts } from "@/lib/worker/schedule";
import { UnexpectedOrdersAlert } from "./UnexpectedOrdersAlert";

// Today: what changed and whether to trust it (docs/DESIGN.md, "Today").
// Proposals and risk usage join in phases 4 and 5.

export default function TodayPage() {
  return (
    <Suspense fallback={<TodaySkeleton />}>
      <Today />
    </Suspense>
  );
}

/** Red alert when the worker stopped without being stopped, or a job hangs: nothing refreshes until it's fixed. */
function WorkerAlert({ worker, now }: { worker: Extract<WorkerState, { state: "gone" | "stuck" }>; now: Date }) {
  return (
    <section role="alert" aria-labelledby="worker-alert" className="flex items-start gap-3 rounded-[22px] border border-loss/40 bg-loss/10 px-5 py-4">
      <OctagonAlert aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-loss" />
      <div className="flex flex-col gap-1">
        <h2 id="worker-alert" className="font-medium">
          {worker.state === "gone" ? `The worker stopped responding ${ago(worker.at, now)}` : "A worker job looks stuck"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {worker.state === "gone" ? (
            <>
              It wasn&apos;t stopped by hand, so it may have crashed, or the PC slept or restarted. Prices, the portfolio, the
              unknown-order check and backups don&apos;t run until it&apos;s back. Start it with <code>npm run worker</code>.
            </>
          ) : (
            <>
              One job started {ago(worker.tickStartedAt, now)} and hasn&apos;t finished. Check the worker&apos;s log, then
              stop it with Ctrl+C and start it again with <code>npm run worker</code>.
            </>
          )}
        </p>
      </div>
    </section>
  );
}

/** Red while the kill switch is on, with when and why. */
function StoppedAlert({ stopped, now }: { stopped: KillSwitch; now: Date }) {
  return (
    <section role="alert" aria-labelledby="stopped-alert" className="flex items-start gap-3 rounded-[22px] border border-loss/40 bg-loss/10 px-5 py-4">
      <OctagonAlert aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-loss" />
      <div className="flex flex-col gap-1">
        <h2 id="stopped-alert" className="font-medium">
          {stopped.exitsHalted ? "Everything is halted" : "Dawn is stopped"}{stopped.since ? ` since ${etWhen(stopped.since, now)}` : ""}
        </h2>
        <p className="text-sm text-muted-foreground">
          {stopped.source && SOURCE_TEXT[stopped.source]} No agent run starts and nothing is bought until you turn the kill switch off in{" "}
          <Link className="underline" href="/settings#kill-switch">Settings</Link>.{" "}
          {exitsText(stopped, canSendOrders(env))}{" "}
          Prices, your portfolio and backups carry on.
        </p>
      </div>
    </section>
  );
}

/** Suggestions waiting for an answer, each with the time left. */
function NeedsYou({ waiting, now }: { waiting: InboxItem[]; now: Date }) {
  return (
    <Panel title="Needs you" labelledBy="needs-you" action={<Link href="/inbox" className="text-sm text-glow hover:underline">Open the inbox</Link>}>
      <ul className="flex flex-col gap-2 text-sm">
        {waiting.slice(0, 5).map(({ pick, state, expiresAt }) => (
          <li key={pick.id} className="flex justify-between gap-3">
            <span>
              <span className="font-medium">{pick.symbol}</span>{" "}
              <span className="text-muted-foreground">· {state === "waiting" ? "waiting for your approval" : "practice answer"}</span>
            </span>
            <span className="shrink-0 text-muted-foreground">{timeLeft(expiresAt, now)}</span>
          </li>
        ))}
        {waiting.length > 5 && <li className="text-muted-foreground">and {waiting.length - 5} more</li>}
      </ul>
    </Panel>
  );
}

/** What Dawn's own Claude use comes to. The plan's limits are in the header (PlanUsage). */
function ClaudePanel({ use, monthUsd }: { use: DawnUse; monthUsd: number }) {
  // The month's value is the one the agent's budget uses, including what's reserved for a run.
  const rows: [string, SpanUse, number][] = [
    ["Last 5 hours", use.fiveHours, use.fiveHours.valueUsd],
    ["Last 7 days", use.sevenDays, use.sevenDays.valueUsd],
    ["This month", use.month, monthUsd],
  ];
  return (
    <Panel title="Dawn's Claude use" labelledBy="spend">
      <table className="w-full text-sm" data-testid="claude-use">
        <thead className="text-left text-xs text-muted-foreground">
          <tr><th className="font-normal"><span className="sr-only">Period</span></th><th className="pb-1 text-right font-normal">Tokens</th><th className="pb-1 text-right font-normal">Value</th></tr>
        </thead>
        <tbody>
          {rows.map(([label, span, usd]) => (
            <tr key={label}>
              <th scope="row" className="py-0.5 text-left font-normal">{label}</th>
              <td className="text-right">{span.tokens === null ? "—" : compactTokens(span.tokens)}</td>
              <td className="text-right">{cost(usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {use.jobs.length > 0 && (
        <p className="text-sm">Last 7 days: {use.jobs.map((j) => `${j.label.toLowerCase()} ${j.percent}%`).join(" · ")}</p>
      )}
      <p className="text-xs text-muted-foreground">
        Value is what the same use costs at API prices, not a bill. {use.month.uncounted > 0 && "Some runs this month have no token count, such as those from before Dawn counted them. "}
        See Agent for its budget.
      </p>
    </Panel>
  );
}

function greeting(now: Date): string {
  const hour = Math.floor(etParts(now).minutes / 60);
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

async function Today() {
  // Read the database on every request, not once at build time.
  await connection();
  const now = new Date();
  const worker = workerState(readHeartbeat(heartbeatFileFor(env.DATABASE_URL)), now);
  const [summary, activity, status, positions, reserve, orders, stopped, waiting, claude] = await Promise.all([
    accountSummary(db, now),
    recentActivity(db, now),
    health(db, now, worker),
    latestPositions(db, now),
    getReserve(db),
    unexpectedOrders(db),
    readKillSwitch(db),
    loadWaiting(db, approvalCeilings(env), now),
    loadDawnUse(db, now),
  ]);
  const held = summary ? reserveStatus(summary.cash, now, reserve) : null;
  const goal = summary ? cycleGoal(now, reserve, summary.value) : null;
  const amountCents = await readPretendCents();
  const dollars = await loadDollarScores(db, now, amountCents, reserve.dueDay);

  return (
    <div className="flex flex-col gap-7">
      {(worker.state === "gone" || worker.state === "stuck") && <WorkerAlert worker={worker} now={now} />}
      {stopped.on && <StoppedAlert stopped={stopped} now={now} />}
      {orders.total > 0 && (
        <UnexpectedOrdersAlert
          total={orders.total}
          orders={orders.orders.map((o) => ({
            id: o.id,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            state: o.state,
            when: etWhen(o.createdAt, now),
            by: placedBy(o),
          }))}
        />
      )}
      {waiting.length > 0 && <NeedsYou waiting={waiting} now={now} />}
      <section aria-label="Account" className="flex flex-col gap-4">
        <span className="text-muted-foreground">
          {greeting(now)} · {etLongDate(now)}
        </span>
        {summary ? (
          <>
            <div className="flex flex-col gap-2.5">
              <h1 className="text-[56px] leading-none font-light tracking-[-0.03em]">
                <span className="sr-only">Account value </span>
                {money(summary.value).split(".")[0]}
                <span className="text-muted-foreground">.{money(summary.value).split(".")[1]}</span>
              </h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                {summary.change && (
                  <span
                    className={`rounded-full px-2.5 py-1 font-medium ${pnlClass(summary.change.amount)} ${
                      summary.change.amount > 0 ? "bg-gain/12" : summary.change.amount < 0 ? "bg-loss/12" : "bg-accent"
                    }`}
                  >
                    {signedMoney(summary.change.amount)} · {signedPercent(summary.change.fraction)} today
                  </span>
                )}
                <span className="text-muted-foreground">
                  Cash {money(summary.cash)} · as of {ago(summary.ts, now)}
                </span>
              </div>
              {held && held.reserveCents > 0 && <ReserveLine held={held} />}
            </div>
            <AreaLine
              values={summary.history.map((p) => p.value)}
              label={`Account value over the last 30 days, from ${money(summary.history[0]?.value ?? 0)} to ${money(summary.value)}`}
            />
          </>
        ) : (
          <>
            <h1 className="text-[56px] leading-none font-light tracking-[-0.03em] text-muted-foreground">$—</h1>
            <Empty title="No portfolio yet">
              The worker reads the account on its first run. Start it with <code>npm run worker</code>.
            </Empty>
          </>
        )}
      </section>

      {held?.remind && <ReserveReminder held={held} />}

      <div className="flex flex-wrap items-stretch gap-5">
        <Panel title={status.ok ? "All systems normal" : "Needs a look"} labelledBy="health" className="flex-[2_1_440px]">
          <ul className="flex flex-col">
            {status.checks.map((c) => (
              <li key={c.name} className="flex items-start gap-3 py-2.5">
                {c.ok ? (
                  <CircleCheck aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-glow" />
                ) : (
                  <CircleAlert aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-loss" />
                )}
                <div className="flex flex-1 flex-col gap-0.5">
                  <span>
                    <span className="font-medium">{c.name}</span>
                    <span className="sr-only">{c.ok ? ": OK" : ": problem"}</span>
                  </span>
                  <span className="text-sm text-muted-foreground">{c.text}</span>
                </div>
                <span className="shrink-0 text-sm text-muted-foreground">{c.at ? ago(c.at, now) : "never"}</span>
              </li>
            ))}
          </ul>
        </Panel>

        <div className="flex flex-[1_1_260px] flex-col gap-5">
          <Panel
            title="Open positions"
            labelledBy="positions"
            action={
              <Link href="/positions" className="text-sm text-glow hover:underline">
                {positions ? `${positions.positions.length} open` : "None"}
              </Link>
            }
          >
            {positions && positions.positions.length > 0 ? (
              <ul className="flex flex-col gap-2 text-sm">
                {positions.positions.slice(0, 4).map((p) => (
                  <li key={p.symbol} className="flex justify-between gap-3">
                    <span>
                      {p.symbol} <span className="text-muted-foreground">· {money(p.marketValue)}</span>
                    </span>
                    {p.pnl === null ? (
                      <span className="text-muted-foreground">cost pending</span>
                    ) : (
                      <span className={pnlClass(p.pnl)}>{signedMoney(p.pnl)}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                {positions ? "No open positions." : "Appears after the first portfolio refresh."}
              </p>
            )}
          </Panel>
          <ClaudePanel use={claude} monthUsd={status.spend.monthUsd} />
          {goal && goal.goalCents > 0 && <GoalPanel goal={goal} value={summary?.value ?? 0} dollars={dollars} amountCents={amountCents} />}
        </div>
      </div>

      <section aria-labelledby="activity" className="flex flex-col gap-1">
        <h2 id="activity" className="mb-2 text-lg font-medium">
          Activity
        </h2>
        {activity.length === 0 ? (
          <Empty title="Nothing yet">The worker&apos;s refreshes, backups, and restore checks show here as they happen.</Empty>
        ) : (
          <ul className="flex flex-col">
            {activity.map((a) => (
              <ActivityRow key={`${a.kind}-${a.at.getTime()}`} item={a} now={now} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** "2026-12-20" → "Dec 20". */
function shortDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function ReserveLine({ held }: { held: ReserveStatus }) {
  const reserve = money(held.reserveCents / 100);
  return (
    <p className="text-sm text-muted-foreground">
      {held.shortCents > 0 ? (
        <span className="text-loss">
          {money(held.shortCents / 100)} short of the {reserve} reserve
        </span>
      ) : (
        <>
          {reserve} reserved for your Claude subscription · {money(held.availableCents / 100)} available to trade
        </>
      )}{" "}
      ·{" "}
      <Link href="/settings" className="text-glow hover:underline">
        Change
      </Link>
    </p>
  );
}

function ReserveReminder({ held }: { held: ReserveStatus }) {
  const when = held.daysUntilDue === 0 ? "today" : shortDate(held.due);
  return (
    <section aria-label="Reminder" className="flex items-start gap-3 rounded-[22px] bg-card px-5 py-4">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 text-glow" />
      <p className="text-sm">
        <span className="font-medium">Claude subscription due {when}:</span> withdraw {money(held.reserveCents / 100)} in
        the Robinhood app. Dawn never moves money.
        {held.shortCents > 0 && (
          <span className="text-muted-foreground"> Cash is {money(held.shortCents / 100)} short of that right now.</span>
        )}
      </p>
    </section>
  );
}

const MODE = { "gated": "gated", "screen-only": "research mode" } as const;

/** What the agent's scored picks would have made this cycle with pretend money, beside the baselines and SPY. */
function PretendLines({ dollars, amountCents }: { dollars: DollarScores; amountCents: number }) {
  const scored = POLICIES.filter((p) => dollars.tables[p].cyclePicks > 0);
  return (
    <div className="flex flex-col gap-1.5 border-t border-muted-foreground/10 pt-3 text-sm text-muted-foreground">
      {scored.length === 0 && <p>Pretend {pretendLabel(amountCents)} per pick: no picks scored yet this cycle.</p>}
      {scored.map((p) => {
        const { cyclePicks, cycleDays, rows } = dollars.tables[p];
        return (
          <p key={p}>
            Pretend {pretendLabel(amountCents)} per pick, {MODE[p]}:{" "}
            {rows.map((r, i) => (
              <span key={r.source}>
                {i > 0 && ", "}
                {DOLLAR_SOURCE_LABEL[r.source]} <span className={`whitespace-nowrap ${pnlClass(Math.round(r.cycleDollars * 100))}`}>{signedMoney(r.cycleDollars)}</span>
              </span>
            ))}{" "}
            ({cyclePicks} {cyclePicks === 1 ? "pick" : "picks"}; {sampleNote(cyclePicks, cycleDays)}).
          </p>
        );
      })}
      <Link href="/agent" className="self-start text-glow hover:underline">
        How this is worked out
      </Link>
    </div>
  );
}

function GoalPanel({ goal, value, dollars, amountCents }: { goal: CycleGoal; value: number; dollars: DollarScores; amountCents: number }) {
  const pct = goal.requiredMonthlyReturn === null ? null : goal.requiredMonthlyReturn * 100;
  return (
    <Panel title="This cycle's goal" labelledBy="goal">
      <p className="text-[28px] leading-none font-light">
        {money(goal.earnedCents / 100)}
        <span className="text-muted-foreground"> of {money(goal.goalCents / 100)}</span>
      </p>
      <p className="text-sm text-muted-foreground">
        {goal.daysLeft === 0 ? "Due today" : `${goal.daysLeft} ${goal.daysLeft === 1 ? "day" : "days"} left`} · ends{" "}
        {shortDate(goal.due)}. No trades yet: earnings count realized profit after costs, from phase 5.
      </p>
      {pct !== null && (
        <p className="text-sm text-muted-foreground">
          Needs about {pct >= 100 ? Math.round(pct).toLocaleString("en-US") : pct.toFixed(1)}% a month on your {money(value)}{" "}
          balance.{!goal.realistic && " At this balance the goal isn't realistic from trading."}
        </p>
      )}
      <PretendLines dollars={dollars} amountCents={amountCents} />
    </Panel>
  );
}

const ICONS = { quotes: RefreshCw, portfolio: Layers, bars: ChartCandlestick, "research-bars": FlaskConical, earnings: CalendarClock, "earnings-history": CalendarClock, "earnings-check": CalendarClock, "research-earnings": FlaskConical, backup: DatabaseBackup, verify: ShieldCheck };

function ActivityRow({ item, now }: { item: ActivityItem; now: Date }) {
  const failed = item.status === "failed";
  const Icon = failed ? CircleAlert : ICONS[item.kind] ?? CircleCheck;
  return (
    <li className="flex items-center gap-3.5 py-2.5">
      <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-card">
        <Icon className={`size-[18px] ${failed ? "text-loss" : "text-glow"}`} strokeWidth={2} />
      </span>
      <span className="min-w-0 flex-1">
        <span className={failed ? "text-loss" : ""}>{item.title}</span>
        {(item.detail || item.costUsd > 0) && (
          <span className="text-muted-foreground">
            {item.detail ? ` · ${item.detail}` : ""}
            {item.costUsd > 0 ? ` · ${cost(item.costUsd)}` : ""}
          </span>
        )}
      </span>
      <span className="shrink-0 text-sm text-muted-foreground">{etWhen(item.at, now)}</span>
    </li>
  );
}

function TodaySkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="flex animate-pulse flex-col gap-7">
      <div className="h-5 w-64 rounded-full bg-card" />
      <div className="h-14 w-72 rounded-2xl bg-card" />
      <div className="h-[180px] rounded-[22px] bg-card/60" />
      <div className="flex gap-5">
        <div className="h-64 flex-[2] rounded-[22px] bg-card" />
        <div className="h-64 flex-1 rounded-[22px] bg-card" />
      </div>
    </div>
  );
}
