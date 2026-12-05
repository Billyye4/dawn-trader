import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import Link from "next/link";
import { db } from "@/lib/db";
import { Empty, Panel } from "@/components/screen";
import { money, signedPercent } from "@/lib/format";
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
  return <div className="flex flex-col gap-7">
    <h1 className="text-[40px] font-light tracking-tight">Suggestions</h1>
    <p className="text-sm text-muted-foreground">Research only. These are logged ideas, not orders or approvals. Confidence does not control sizing or eligibility.</p>
    {!picks.length ? <Empty title="No agent suggestions yet">Eligible candidates and fresh quotes are needed before an enabled agent runs. <Link className="underline" href="/agent">Check Agent status</Link>.</Empty> :
    picks.map(p => <Panel key={p.id} title={p.symbol} labelledBy={"pick-" + p.id}>
      <p className="text-xs text-muted-foreground">Run #{p.agentRunId} · {p.sessionDate} · {p.run.promptVersion} · confidence {p.confidence === null ? "—" : (p.confidence * 100).toFixed(0) + "%"}</p>
      <p className="max-w-prose leading-relaxed">{p.thesis}</p>
      <ul className="list-inside list-disc text-sm text-muted-foreground">{(p.risks as string[]).map((r, i) => <li key={i}>{r}</li>)}</ul>
      <p className="text-sm">Observed {money(p.priceAtSuggestion)} · research stop {money(p.stop)} · target {money(p.target)}</p>
      <p className="text-xs text-muted-foreground">Price observed {p.priceObservedAt.toISOString()}. Stop and target are computed by code; there is no executable order.</p>
      <div className="flex flex-wrap gap-4 text-sm">{[1, 5, 20].map(d => {
        const s = p.scores.find(s => s.horizonDays === d);
        return <span key={d}>{d} sessions: {s ? signedPercent(s.returnPct / 100) + " · excess " + signedPercent(s.excessReturnPct / 100) : "pending"}</span>;
      })}</div>
      <Link className="text-sm underline" href={"/markets?symbol=" + encodeURIComponent(p.symbol)}>Open chart</Link>
    </Panel>)}
  </div>;
}
