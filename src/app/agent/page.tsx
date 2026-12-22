import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { db } from "@/lib/db";
import { env, isDemoDatabase } from "@/lib/env";
import { budgetUsage } from "@/lib/agent/budget";
import { Panel, Empty } from "@/components/screen";
import { signedPercent } from "@/lib/format";
import { POLICIES, POLICY_LABEL, policyOf } from "@/lib/agent/policy";
import { comparisonByPolicy, SOURCE_LABEL } from "@/lib/agent/comparison";
import { loadPractice } from "@/lib/approvals/practice";
import { loadDollarScores } from "@/lib/agent/dollars";
import { readPretendCents } from "@/lib/agent/pretend-cookie";
import { readKillSwitch } from "@/lib/kill-switch";
import { getReserve } from "@/lib/reserve";
import { requestAgentRun } from "./actions";
import { DollarPanel } from "./DollarPanel";
import { PracticePanel } from "./PracticePanel";
import { RunAgentButton } from "./RunAgentButton";
export const metadata: Metadata = { title: "Agent · Dawn" };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
export default function AgentPage({ searchParams }: PageProps<"/agent">) {
  return <Suspense fallback={<p aria-busy="true">Loading agent research...</p>}><Agent searchParams={searchParams} /></Suspense>;
}
async function Agent({ searchParams }: { searchParams: PageProps<"/agent">["searchParams"] }) {
  await connection();
  const params = await searchParams;
  const [runs, usage, scores, stopped] = await Promise.all([
    db.agentRun.findMany({ orderBy: { id: "desc" }, take: 50, include: { _count: { select: { suggestions: true } } } }),
    budgetUsage(db, new Date()),
    db.suggestionScore.findMany({ include: { suggestion: { select: { source: true, run: { select: { candidatePolicy: true } } } } } }),
    readKillSwitch(db),
  ]);
  const runStats = await db.agentRun.groupBy({ by: ["candidatePolicy", "status", "detail"], _count: { _all: true } });
  const tables = comparisonByPolicy(scores.map(s => ({ policy: s.suggestion.run.candidatePolicy, source: s.suggestion.source, horizonDays: s.horizonDays, excessReturnPct: s.excessReturnPct })));
  const amountCents = await readPretendCents();
  const dollars = await loadDollarScores(db, new Date(), amountCents, (await getReserve(db)).dueDay);
  const practice = await loadPractice(db, new Date());
  const demo = isDemoDatabase(env.DATABASE_URL);
  return <div className="flex flex-col gap-7">
    <div className="flex flex-wrap items-center justify-between gap-4"><h1 className="text-[40px] font-light tracking-tight">Agent</h1>
      <form action={requestAgentRun}><RunAgentButton disabled={demo || !env.DAWN_AGENT_ENABLED || stopped.on} /></form></div>
    <p className="text-sm text-muted-foreground">{demo ? "Demo fixtures only; the model is disabled." : env.DAWN_AGENT_ENABLED ? "Read-only research agent enabled." : "Agent disabled. Set DAWN_AGENT_ENABLED=true in .env and restart to enable paid model runs."}</p>
    {stopped.on && <p role="status" className="text-sm text-loss" data-testid="agent-stopped">The kill switch is on, so no run starts. Turn it off in Settings.</p>}
    <Panel title="Monthly Claude budget" labelledBy="budget">
      <p className="text-3xl font-light">${usage.totalUsd.toFixed(2)} / ${env.DAWN_AGENT_MONTHLY_USD.toFixed(2)}</p>
      <p className="text-sm text-muted-foreground">Agent charged/reserved ${usage.agentUsd.toFixed(2)} · observed data-ingest cost ${usage.ingestUsd.toFixed(2)} · per-run cap ${env.DAWN_AGENT_MAX_RUN_USD.toFixed(2)}.</p>
      {(usage.unknownAgent || usage.unknownIngest) && <p role="status" className="text-sm">Unresolved usage blocks new agent runs. Check local usage before settling a failed run.</p>}
    </Panel>
    <Panel title="Agent versus baselines" labelledBy="comparisons">
      <p className="text-sm text-muted-foreground">Paired choices from the same surviving set. Returns are hypothetical price moves, not executed trading performance. Benchmark: SPY (a generated demo benchmark in demo mode). Gated runs and research-mode runs are scored separately and never pooled: research-mode picks all failed the backtest gate, and only gated stocks can ever reach the phase 5 checklist.</p>
      {POLICIES.map(policy => {
        const stats = runStats.filter(r => policyOf(r.candidatePolicy) === policy);
        const count = (f: (r: (typeof stats)[number]) => boolean) => stats.filter(f).reduce((a, r) => a + r._count._all, 0);
        return <div key={policy} className="flex flex-col gap-2" data-testid={"comparison-" + policy}>
          <h3 className="text-sm font-medium">{POLICY_LABEL[policy]}</h3>
          <p className="text-xs text-muted-foreground">{plural(count(() => true), "run")} · {count(r => r.status === "ok" && r.detail === null)} with picks · {count(r => r.status === "ok" && r.detail === "Agent abstained.")} abstained · {count(r => r.status === "skipped")} skipped</p>
          <div className="overflow-x-auto"><table className="w-full text-sm"><caption className="sr-only">{POLICY_LABEL[policy]}: scored suggestions by source and horizon</caption>
            <thead><tr>{["Source", "Horizon", "Scored", "Positive excess", "Mean excess"].map(h => <th key={h} className="px-3 py-2 text-left font-medium">{h}</th>)}</tr></thead>
            <tbody>{tables[policy].map(row =>
              <tr key={row.source + row.days}><td className="px-3 py-2">{SOURCE_LABEL[row.source]}</td><td>{row.days} sessions</td><td>{row.scored}</td><td>{row.positiveShare === null ? "—" : (100 * row.positiveShare).toFixed(0) + "%"}</td><td>{row.meanExcessPct === null ? "pending" : signedPercent(row.meanExcessPct / 100)}</td></tr>)}</tbody></table></div>
        </div>;
      })}
      <p className="text-sm text-muted-foreground">&quot;Strongest trend&quot; is a simple rule for the agent to beat: the stock furthest above its 50-day average, measured in its own usual daily swings. It hasn&apos;t been tested as a way to trade.</p>
    </Panel>
    <DollarPanel scores={dollars} amountCents={amountCents} />
    <PracticePanel result={practice} />
    <Panel title="Recent runs" labelledBy="runs">
      {!runs.length ? <Empty title="No runs logged">The worker checks the pre-open and midday slots on trading days. It skips empty candidate sets without starting Claude.</Empty> :
      <ul className="space-y-4">{runs.map(r => <li key={r.id} aria-current={String(r.id) === params.run ? "true" : undefined} className="text-sm">
        <p className="font-medium">#{r.id} · {r.status} · {POLICY_LABEL[policyOf(r.candidatePolicy)]} · {r.startedAt.toISOString()} · {r._count.suggestions} picks including baselines</p>
        <p className="text-muted-foreground">{r.detail ?? r.promptVersion} · {r.costUsd === null ? "cost unresolved; reserved $" + (r.reservedCents / 100).toFixed(2) : "$" + r.costUsd.toFixed(4)}</p>
      </li>)}</ul>}
    </Panel>
  </div>;
}
