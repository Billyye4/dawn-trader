import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDashed, CircleMinus } from "lucide-react";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { Empty, Panel } from "@/components/screen";
import { money, signedPercent } from "@/lib/format";
import { dollars } from "@/lib/checklist/checklist";
import { approvedLine, loadDryRuns, summarize, type DryRun, type Mark } from "@/lib/checklist/dry-run";
import { ceilingsFrom } from "@/lib/checklist/limits";
import { readKillSwitch } from "@/lib/kill-switch";
import { researchLabel } from "@/lib/agent/policy";
import { loadLimits } from "@/lib/checklist/limit-store";
export const metadata: Metadata = { title: "Inbox · Dawn" };
export default function InboxPage() {
  return <Suspense fallback={<p aria-busy="true">Loading suggestions...</p>}><Inbox /></Suspense>;
}
async function Inbox() {
  await connection();
  const picks = await db.suggestion.findMany({
    where: { source: "agent" }, orderBy: { createdAt: "desc" }, take: 100,
    include: { scores: { orderBy: { horizonDays: "asc" } }, run: true },
  });
  const ceilings = ceilingsFrom(env);
  const runs = await loadDryRuns(db, picks, await loadLimits(db, new Date()), ceilings);
  const stopped = await readKillSwitch(db);
  const summary = summarize([...runs.values()]);
  return <div className="flex flex-col gap-7">
    <h1 className="text-[40px] font-light tracking-tight">Suggestions</h1>
    <p className="text-sm text-muted-foreground">Research only. These are logged ideas, not orders or approvals. Confidence does not control sizing or eligibility.</p>
    {stopped.on && <p role="status" className="text-sm text-loss" data-testid="inbox-stopped">The kill switch is on, so every real order would be blocked. The dry run below still assumes it&apos;s off, to show how the other rules do.</p>}
    {picks.length > 0 && <Panel title="Checklist dry run" labelledBy="dry-run-summary">
      <p className="text-sm" data-testid="dry-run-summary">
        Of {summary.total} {summary.total === 1 ? "suggestion" : "suggestions"}, {summary.passed} would pass
        {summary.unavailable > 0 && <>, {summary.unavailable} couldn&apos;t be checked</>}.
        {summary.blocks.length > 0 && <> Most common block: {summary.blocks[0].label} ({summary.blocks[0].count}).</>}
      </p>
      {summary.blocks.length > 1 && <ul className="text-sm text-muted-foreground">{summary.blocks.map(b => <li key={b.rule}>{b.label}: {b.count}</li>)}</ul>}
      <p className="text-xs text-muted-foreground">
        What the phase 5 checklist would decide for each suggestion, against your account when it was made and the limits in force now. Nothing is sent. It assumes a fresh quote, regular hours, your approval and the kill switch off, which only exist when an order is sent; everything else is checked.
        {" "}{ceilings ? "Ceilings: from .env." : "Ceilings: the suggested $100 per order and $300 a day, since .env sets none (so real orders stay blocked)."}
      </p>
    </Panel>}
    {!picks.length ? <Empty title="No agent suggestions yet">Eligible candidates and fresh quotes are needed before an enabled agent runs. <Link className="underline" href="/agent">Check Agent status</Link>.</Empty> :
    picks.map(p => <Panel key={p.id} title={p.symbol} labelledBy={"pick-" + p.id}>
      <p className="text-xs text-muted-foreground">Run #{p.agentRunId} · {p.sessionDate} · {p.run.promptVersion} · confidence {p.confidence === null ? "—" : (p.confidence * 100).toFixed(0) + "%"}</p>
      {(() => {
        const label = researchLabel(p.run.candidatePolicy, p.run.context, p.symbol);
        return label && <p className="w-fit rounded-full bg-accent px-3 py-1 text-xs" data-testid="research-label">{label}</p>;
      })()}
      <p className="max-w-prose leading-relaxed">{p.thesis}</p>
      <ul className="list-inside list-disc text-sm text-muted-foreground">{(p.risks as string[]).map((r, i) => <li key={i}>{r}</li>)}</ul>
      <p className="text-sm">Observed {money(p.priceAtSuggestion)} · research stop {money(p.stop)} · target {money(p.target)}</p>
      <p className="text-xs text-muted-foreground">Price observed {p.priceObservedAt.toISOString()}. Stop and target are computed by code; there is no executable order.</p>
      <div className="flex flex-wrap gap-4 text-sm">{[1, 5, 20].map(d => {
        const s = p.scores.find(s => s.horizonDays === d);
        return <span key={d}>{d} sessions: {s ? signedPercent(s.returnPct / 100) + " · excess " + signedPercent(s.excessReturnPct / 100) : "pending"}</span>;
      })}</div>
      <DryRunDetail run={runs.get(p.id)} />
      <Link className="text-sm underline" href={"/markets?symbol=" + encodeURIComponent(p.symbol)}>Open chart</Link>
    </Panel>)}
  </div>;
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
      <ul className="flex flex-col gap-1">{run.marks.map(m => {
        const { Icon, className, text } = MARK_ICON[m.mark];
        return <li key={m.rule} className="flex items-center gap-2">
          <Icon aria-hidden="true" className={`size-4 shrink-0 ${className}`} />
          <span className={m.mark === "not reached" ? "text-muted-foreground" : ""}>{m.label}</span>
          <span className="sr-only">: {text}</span>
          {m.mark === "assumed" && <span className="text-xs text-muted-foreground">(assumed)</span>}
        </li>;
      })}</ul>
      {run.result.warnings.map(w => <p key={w.kind} className="text-muted-foreground">Warning: {w.detail}</p>)}
    </div>}
  </details>;
}
