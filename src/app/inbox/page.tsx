import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDashed, CircleMinus } from "lucide-react";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { Empty, Panel } from "@/components/screen";
import { etWhen, money, signedPercent } from "@/lib/format";
import { approvalCeilings, type ApprovalCheck } from "@/lib/approvals/check";
import { timeLeft } from "@/lib/approvals/expiry";
import { isTab, loadInbox, TABS, tabOf, type InboxItem, type PickState, type Tab } from "@/lib/approvals/inbox";
import { dollars } from "@/lib/checklist/checklist";
import { approvedLine, loadDryRuns, summarize, type DryRun, type Mark, type RuleMark } from "@/lib/checklist/dry-run";
import { HOLD_DAYS } from "@/lib/checklist/hold-limit";
import { ceilingsFrom } from "@/lib/checklist/limits";
import { orderStatus } from "@/lib/execution/describe";
import { wasNeverMade } from "@/lib/execution/submit";
import { canSendOrders } from "@/lib/execution/make-broker";
import { readKillSwitch } from "@/lib/kill-switch";
import { researchLabel } from "@/lib/agent/policy";
import { loadLimits } from "@/lib/checklist/limit-store";
import { pinStatus } from "@/lib/security/pin";
import { loadThemes } from "@/lib/stock-themes/store";
import { ApproveForm, PracticeForm, RejectForm, WithdrawForm } from "./AnswerForms";
export const metadata: Metadata = { title: "Inbox · Dawn" };

const TAB_LABEL: Record<Tab, string> = { waiting: "Waiting", blocked: "Blocked", history: "History" };
const EMPTY: Record<Tab, { title: string; text: string }> = {
  waiting: { title: "Nothing is waiting for you", text: "New suggestions show here until the market closes that day." },
  blocked: { title: "Nothing is blocked", text: "Suggestions that passed the backtest gate but that the checklist stops right now show here, with the reason." },
  history: { title: "No history yet", text: "Answered and expired suggestions move here." },
};

export default function InboxPage({ searchParams }: PageProps<"/inbox">) {
  return <Suspense fallback={<p aria-busy="true">Loading suggestions...</p>}><Inbox searchParams={searchParams} /></Suspense>;
}
async function Inbox({ searchParams }: { searchParams: PageProps<"/inbox">["searchParams"] }) {
  await connection();
  const params = await searchParams;
  const tab: Tab = isTab(params.tab) ? params.tab : "waiting";
  const now = new Date();
  const [items, stopped, pin] = await Promise.all([loadInbox(db, approvalCeilings(env), now), readKillSwitch(db), pinStatus(db, now)]);
  const counts = Object.fromEntries(TABS.map((t) => [t, items.filter((i) => tabOf(i.state) === t).length])) as Record<Tab, number>;
  const shown = items.filter((i) => tabOf(i.state) === tab);
  return <div className="flex flex-col gap-7">
    <h1 className="text-[40px] font-light tracking-tight">Inbox</h1>
    <p className="text-sm text-muted-foreground">The agent&apos;s suggestions. {canSendOrders(env)
      ? "This is the demo: orders you approve go to a pretend broker, at any time of day."
      : "Dawn can't place orders yet, so nothing here buys or sells."} Each one waits for you until the market closes.</p>
    <nav aria-label="Inbox" className="flex flex-wrap gap-2">{TABS.map((t) =>
      <Link key={t} href={t === "waiting" ? "/inbox" : `/inbox?tab=${t}`} aria-current={t === tab ? "page" : undefined}
        className={`inline-flex h-10 items-center rounded-full px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${t === tab ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60"}`}>
        {TAB_LABEL[t]} ({counts[t]})
      </Link>)}</nav>
    {stopped.on && <p role="status" className="text-sm text-loss" data-testid="inbox-stopped">The kill switch is on, so nothing can be approved or sent, and turning it on ended any open approval. Practice answers still work.</p>}
    {tab === "history" && items.length > 0 && <DryRunSummaryPanel items={items} now={now} />}
    {!items.length ? <Empty title="No agent suggestions yet">Eligible candidates and fresh quotes are needed before an enabled agent runs. <Link className="underline" href="/agent">Check Agent status</Link>.</Empty>
      : !shown.length ? <Empty title={EMPTY[tab].title}>{EMPTY[tab].text}</Empty>
      : <Picks items={shown} now={now} pinSet={pin.set} />}
  </div>;
}

/** What the checklist would have decided for every suggestion, when it was made. */
async function DryRunSummaryPanel({ items, now }: { items: InboxItem[]; now: Date }) {
  const ceilings = ceilingsFrom(env);
  const summary = summarize([...(await loadDryRuns(db, items.map((i) => i.pick), await loadLimits(db, now), await loadThemes(db, now), ceilings)).values()]);
  return <Panel title="Checklist dry run" labelledBy="dry-run-summary">
    <p className="text-sm" data-testid="dry-run-summary">
      Of {summary.total} {summary.total === 1 ? "suggestion" : "suggestions"}, {summary.passed} would have passed
      {summary.unavailable > 0 && <>, {summary.unavailable} couldn&apos;t be checked</>}.
      {summary.blocks.length > 0 && <> Most common block: {summary.blocks[0].label} ({summary.blocks[0].count}).</>}
    </p>
    {summary.blocks.length > 1 && <ul className="text-sm text-muted-foreground">{summary.blocks.map(b => <li key={b.rule}>{b.label}: {b.count}</li>)}</ul>}
    <p className="text-xs text-muted-foreground">
      What the checklist would decide for each suggestion, against your account when it was made and the limits in force now. It assumes a fresh quote, regular hours, your approval and the kill switch off; everything else is checked.
      {" "}{ceilings ? "Ceilings: from .env." : "Ceilings: the suggested $100 per order and $300 a day, since .env sets none (so real orders stay blocked)."}
    </p>
  </Panel>;
}

async function Picks({ items, now, pinSet }: { items: InboxItem[]; now: Date; pinSet: boolean }) {
  // A pick with a live check shows that; the others show the dry run from when they were made.
  const runs = await loadDryRuns(db, items.filter((i) => !i.check).map((i) => i.pick), await loadLimits(db, now), await loadThemes(db, now), ceilingsFrom(env));
  return items.map((item) => {
    const p = item.pick;
    const label = researchLabel(p.run.candidatePolicy, p.run.context, p.symbol);
    return <Panel key={p.id} title={p.symbol} labelledBy={"pick-" + p.id}
      action={<span className="text-sm text-muted-foreground" data-testid="pick-state">{stateText(item, now)}</span>}>
      <p className="text-xs text-muted-foreground">Run #{p.agentRunId} · {p.sessionDate} · {p.run.promptVersion} · confidence {p.confidence === null ? "—" : (p.confidence * 100).toFixed(0) + "%"}</p>
      {label && <p className="w-fit rounded-full bg-accent px-3 py-1 text-xs" data-testid="research-label">{label}</p>}
      <p className="max-w-prose leading-relaxed">{p.thesis}</p>
      <ul className="list-inside list-disc text-sm text-muted-foreground">{(p.risks as string[]).map((r, i) => <li key={i}>{r}</li>)}</ul>
      <AnswerPanel item={item} pinSet={pinSet} />
      <p className="text-sm">Observed {money(p.priceAtSuggestion)} · research stop {money(p.stop)} · target {money(p.target)}</p>
      <p className="text-xs text-muted-foreground">Price observed {p.priceObservedAt.toISOString()}. Stop and target are computed by code.</p>
      {tabOf(item.state) === "history" && <div className="flex flex-wrap gap-4 text-sm">{[1, 5, 20].map(d => {
        const s = p.scores.find(s => s.horizonDays === d);
        return <span key={d}>{d} sessions: {s ? signedPercent(s.returnPct / 100) + " · excess " + signedPercent(s.excessReturnPct / 100) : "pending"}</span>;
      })}</div>}
      {item.check ? <LiveCheckDetail check={item.check} /> : <DryRunDetail run={runs.get(p.id)} />}
      <Link className="text-sm underline" href={"/markets?symbol=" + encodeURIComponent(p.symbol)}>Open chart</Link>
    </Panel>;
  });
}

const STATE_TEXT: Record<Exclude<PickState, "waiting" | "practice" | "blocked" | "practised" | "ordering" | "ordered">, string> = {
  approved: "Approved, not sent", stopped: "Approval ended by the kill switch", withdrawn: "Withdrawn", rejected: "Rejected",
  expired: "Expired without an answer", lapsed: "Approved, expired before it was sent",
};
function stateText({ state, pick, expiresAt }: InboxItem, now: Date): string {
  if (state === "waiting" || state === "practice" || state === "blocked") return timeLeft(expiresAt, now);
  if (pick.order && (state === "ordering" || state === "ordered")) return orderStatus(pick.order, now) + (pick.order.finishedAt ? ` · ${etWhen(pick.order.finishedAt, now)}` : "");
  if (state === "practised") return `Practice answer: ${pick.practice?.yes ? "Yes" : "No"}`;
  const at = pick.approval?.withdrawnAt ?? pick.approval?.decidedAt;
  if (state === "ordering" || state === "ordered") return "";
  return state === "approved" ? `${STATE_TEXT.approved} · ${timeLeft(expiresAt, now)}` : STATE_TEXT[state] + (at ? ` · ${etWhen(at, now)}` : "");
}

/** The order and the buttons, or what was decided. */
function AnswerPanel({ item: { pick, state, check, notSent }, pinSet }: { item: InboxItem; pinSet: boolean }) {
  if (state === "practice") return <PracticeForm id={pick.id} />;
  if (state === "blocked" || state === "waiting") return <div className="flex flex-col gap-3 rounded-2xl bg-muted-foreground/5 p-4" data-testid="answer">
    {check && (check.ok ? <>
      <p className="font-medium">{headline(check.order)}</p>
      <ul className="text-sm text-muted-foreground">{orderLines(check.order).map((l) => <li key={l}>{l}</li>)}</ul>
      {check.warnings.map((w) => <p key={w.kind} className="text-sm">Warning: {w.detail}</p>)}
      <ApproveForm id={pick.id} quantity={check.order.quantity} limitCents={check.order.limitCents} order={{ headline: headline(check.order), lines: orderLines(check.order) }} pinSet={pinSet} canSend={canSendOrders(env)} />
    </> : <p className="text-sm"><span className="font-medium text-loss">Can&apos;t be approved now.</span> {check.detail}</p>)}
    <RejectForm id={pick.id} />
  </div>;
  const a = pick.approval;
  if (!a) return null;
  return <div className="flex flex-col gap-3 text-sm" data-testid="answer">
    {a.decision === "approved" && a.quantity !== null && a.limitCents !== null && <p>{state === "approved" || pick.order ? "You approved" : "You had approved"}: buy {a.quantity} {a.quantity === 1 ? "share" : "shares"} at {dollars(a.limitCents)} or less.{!pick.order && " Nothing was sent."}</p>}
    {notSent && <p data-testid="not-sent">{state === "approved" ? "Not sent yet" : "Why it wasn't sent"}: {notSent}{state === "approved" && canSendOrders(env) && " Dawn keeps trying."}</p>}
    {pick.order && wasNeverMade(pick.order) && <p>The request never reached the broker, so nothing was bought. This approval is used up, and Dawn won&apos;t send it again.</p>}
    {pick.order && <p>{pick.order.filledQty > 0 && pick.order.avgFillPrice !== null
      ? `Bought ${pick.order.filledQty} of ${pick.order.quantity} at ${money(pick.order.avgFillPrice)} on average. ` : ""}<Link className="underline" href="/positions#orders">See the order</Link></p>}
    {a.note && <p className="text-muted-foreground">Your note: {a.note}</p>}
    {state === "approved" && <WithdrawForm id={pick.id} />}
    {state === "ordering" && !a.withdrawnAt && pick.order?.cancelReason === null && <WithdrawForm id={pick.id} ordered />}
  </div>;
}

type Order = Extract<ApprovalCheck, { ok: true }>["order"];
const headline = (o: Order) => `Buy ${o.quantity} ${o.quantity === 1 ? "share" : "shares"} of ${o.symbol} at ${dollars(o.limitCents)} or less`;
const orderLines = (o: Order) => [
  `Total: at most ${dollars(o.valueCents)}, ${(o.equityShareBps / 100).toFixed(1)}% of the account`,
  `Stop ${dollars(o.stopCents)} · target ${dollars(o.targetCents)}`,
  `Sold near the close of trading day ${HOLD_DAYS} if neither is reached`,
  `At risk if the stop is hit: ${dollars(o.riskCents)}`,
];

function LiveCheckDetail({ check }: { check: ApprovalCheck }) {
  if (!check.marks.length) return null;
  return <details className="rounded-2xl bg-muted-foreground/5 p-3 text-sm" data-testid="live-check">
    <summary className="cursor-pointer"><span className="font-medium">Checklist now: </span>{check.ok ? "passes" : <span className="text-loss">blocked</span>}</summary>
    <div className="mt-3 flex flex-col gap-2">
      <Marks marks={check.marks} />
      <p className="text-muted-foreground">Checked against your account as Dawn last read it. A price seconds old, regular hours and your approval are checked right before an order is sent, along with everything else again.</p>
    </div>
  </details>;
}

function Marks({ marks }: { marks: RuleMark[] }) {
  return <ul className="flex flex-col gap-1">{marks.map(m => {
    const { Icon, className, text } = MARK_ICON[m.mark];
    return <li key={m.rule} className="flex items-center gap-2">
      <Icon aria-hidden="true" className={`size-4 shrink-0 ${className}`} />
      <span className={m.mark === "not reached" ? "text-muted-foreground" : ""}>{m.label}</span>
      <span className="sr-only">: {text}</span>
      {m.mark === "assumed" && <span className="text-xs text-muted-foreground">(assumed)</span>}
    </li>;
  })}</ul>;
}

const MARK_ICON: Record<Mark, { Icon: typeof CircleCheck; className: string; text: string }> = {
  passed: { Icon: CircleCheck, className: "text-glow", text: "passed" },
  assumed: { Icon: CircleDashed, className: "text-muted-foreground", text: "assumed" },
  failed: { Icon: CircleAlert, className: "text-loss", text: "failed" },
  "not reached": { Icon: CircleMinus, className: "text-muted-foreground/60", text: "not reached" },
};

function DryRunDetail({ run }: { run: DryRun | undefined }) {
  if (!run) return null;
  return <details className="rounded-2xl bg-muted-foreground/5 p-3 text-sm" data-testid="dry-run">
    <summary className="cursor-pointer">
      <span className="font-medium">Checklist (dry run): </span>
      {run.kind === "unavailable" ? <span className="text-muted-foreground">can&apos;t check. {run.reason}</span>
        : run.result.ok ? <span>{approvedLine(run)}</span>
        : <span className="text-loss">blocked. {run.result.detail}</span>}
    </summary>
    {run.kind === "checked" && <div className="mt-3 flex flex-col gap-2">
      {run.result.ok && <p className="text-muted-foreground">
        At risk if the stop is hit: {dollars(run.riskCents ?? 0)} · {((run.equityShareBps ?? 0) / 100).toFixed(1)}% of the account{run.result.order.auto ? " · auto" : ""}
      </p>}
      <Marks marks={run.marks} />
      {run.result.warnings.map(w => <p key={w.kind} className="text-muted-foreground">Warning: {w.detail}</p>)}
    </div>}
  </details>;
}
