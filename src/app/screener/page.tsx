import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { Empty, Panel } from "@/components/screen";
import { db } from "@/lib/db";
import { describeReport, lastReports } from "@/lib/earnings";
import { ago, money } from "@/lib/format";
import { currentScreenRun } from "@/lib/screen/run";
import { RULE_SET_VERSION } from "@/lib/screen/rules";
import { etParts } from "@/lib/worker/schedule";
import { refreshScreen } from "./actions";
import { RunButton } from "./RunButton";

export const metadata: Metadata = { title: "Screener · Dawn" };
const pct = (n: number | null) => n === null ? "—" : (n * 100).toFixed(1) + "%";

export default function ScreenerPage({ searchParams }: PageProps<"/screener">) {
  return <Suspense fallback={<p aria-busy="true">Loading screen results...</p>}>
    <Screener searchParams={searchParams} />
  </Suspense>;
}

async function Screener({ searchParams }: { searchParams: PageProps<"/screener">["searchParams"] }) {
  await connection();
  const params = await searchParams;
  const runId = typeof params.run === "string" && /^\d+$/.test(params.run) ? Number(params.run) : null;
  const runs = await db.screenRun.findMany({ take: 50, orderBy: { id: "desc" }, include: { _count: { select: { results: true } } } });
  const active = runId === null ? await currentScreenRun(db) : null;
  const selectedId = runId ?? active?.id ?? null;
  const run = selectedId !== null && Number.isSafeInteger(selectedId)
    ? await db.screenRun.findUnique({ where: { id: selectedId }, include: { results: { orderBy: { score: "desc" }, include: { backtests: true } } } })
    : null;
  const now = new Date();
  // Only reports up to the run's own date, so an old run doesn't show later news.
  const reports = run ? await lastReports(db, run.results.map(r => r.symbol), etParts(run.asOf).date) : new Map();
  return <div className="flex flex-col gap-7">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-[40px] leading-none font-light tracking-tight">Screener</h1>
      <form action={refreshScreen}><RunButton /></form>
    </div>
    <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
      Experimental rules. Historical results are not predictive. In-sample numbers are optimistic; the holdout is a retrospective check.
      Today&apos;s watchlist has survivorship bias. No rule version is adopted for live trading.
    </p>
    <Panel title="Screen runs" labelledBy="runs">
      <form method="get" className="flex flex-wrap items-center gap-3">
        <label htmlFor="run">Stored run</label>
        <select key={run?.id ?? "none"} name="run" id="run" defaultValue={run?.id ?? ""} className="max-w-full rounded-xl border border-input bg-background px-3 py-2">
          {!run && <option value="">Select a run</option>}
          {run && !runs.some(r => r.id === run.id) && <option value={run.id}>#{run.id} · {run.kind}</option>}
          {runs.map(r => <option key={r.id} value={r.id}>#{r.id} · {etParts(r.asOf).date} ET · {r.kind} · {r._count.results} symbols</option>)}
        </select>
        <button className="rounded-full bg-accent px-4 py-2 text-sm">View</button>
      </form>
    </Panel>
    {!run ? <Empty title={runId ? "Run not found" : "No screen run yet"}>
      Run a screen above after the worker has collected daily bars. Each watched symbol gets a result, even when its history is insufficient.
    </Empty> : <>
      <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2" aria-label="Screen funnel">
        <span><strong className="text-4xl font-light">{run.results.length}</strong> screened</span>
        <span><strong className="text-4xl font-light">{run.results.filter(r => r.passed).length}</strong> passed screen</span>
        <span><strong className="text-4xl font-light">{run.results.filter(r => r.eligible).length}</strong> passed both gates</span>
      </div>
      <p className="text-sm text-muted-foreground">
        #{run.id} · {run.kind} · {run.ruleSetVersion} · {run.validationVersion} · as of {etParts(run.asOf).date} ET · computed {ago(run.ts, now)}.
        {run.kind === "replay" && " Replay uses currently stored, possibly revised history."}
        {run.ruleSetVersion !== RULE_SET_VERSION && " This run uses an older rule version."}
        {etParts(run.asOf).date !== etParts(now).date && " Historical snapshot; run again for current results."}
      </p>
      <Panel title="Watchlist results" labelledBy="results">
        {run.results.length === 0 ? <Empty title="The watchlist was empty">Add symbols on Markets, collect bars, then run the screen again.</Empty> :
        <div className="overflow-x-auto">
          <table className="w-full min-w-[850px] text-sm">
            <caption className="sr-only">Screen scores and historical gate results. Expand a symbol for rule values and execution assumptions.</caption>
            <thead><tr className="text-left text-muted-foreground">
              {["Symbol / rules", "Score", "Screen", "In-sample · 95% range", "Holdout · 95% range", "Final gate"].map(h => <th scope="col" key={h} className="px-3 py-3 font-medium">{h}</th>)}
            </tr></thead>
            <tbody>{run.results.map(row => <tr key={row.id} className="align-top">
              <td className="px-3 py-4">
                <details><summary className="cursor-pointer font-medium">{row.symbol}</summary>
                  <div className="mt-3 max-w-72 space-y-2 text-muted-foreground">
                    <p>Bar date: {row.barAt?.toISOString().slice(0, 10) ?? "none"}</p>
                    {(row.rules as unknown as { name: string; value: number | null; threshold: string; passed: boolean }[]).map(r =>
                      <p key={r.name}>{r.passed ? "Pass" : "Fail"} · {r.threshold}: {r.value?.toFixed(3) ?? "not available"}</p>)}
                    <p>Indicators: {JSON.stringify(row.indicators)}</p>
                    <p>Signal stop {row.stop === null ? "—" : money(row.stop)} · target {row.target === null ? "—" : money(row.target)}</p>
                    <p>Last earnings: {describeReport(reports.get(row.symbol))}. For reading only; the screen doesn&apos;t use it.</p>
                    <Link className="underline" href={`/markets?symbol=${encodeURIComponent(row.symbol)}`}>Open chart</Link>
                  </div>
                </details>
              </td>
              <td className="px-3 py-4 text-right tabular-nums">{row.score}/100</td>
              <td className="px-3 py-4">{row.passed ? "Passed" : row.failedRule}</td>
              {["in-sample", "holdout"].map(period => {
                const b = row.backtests.find(b => b.period === period);
                return <td key={period} className="px-3 py-4 tabular-nums">{b ? <div className="space-y-1">
                  <p>{pct(b.hitRate)} · [{pct(b.hitRateLow)}, {pct(b.hitRateHigh)}]</p>
                  <p className="text-muted-foreground">{b.samples} closed · {b.pending} pending</p>
                  <p>Mean net {b.avgNetReturnPct === null ? "—" : b.avgNetReturnPct.toFixed(2) + "%"}</p>
                  <p className="text-muted-foreground">{b.passed ? "Gate passed" : b.failedRule}</p>
                </div> : "—"}</td>;
              })}
              <td className="px-3 py-4">{row.eligible ? "Passed · experimental" : !row.passed ? row.failedRule : row.gateFailure}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </Panel>
      <Panel title="Method saved with this run" labelledBy="method">
        <p className="text-sm text-muted-foreground">Next-bar open entries · stop first if both levels touch · 20-bar maximum hold · one position per symbol.
          Pending outcomes are excluded. Both periods need 20 closed trades, Wilson lower bound ≥ 50%, and positive mean return after costs.
          Costs and cutoff below are research assumptions; this is not a portfolio simulation.</p>
        <pre className="overflow-x-auto text-xs">{JSON.stringify(run.config, null, 2)}</pre>
      </Panel>
    </>}
  </div>;
}
