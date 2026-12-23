import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { Empty, Panel, pnlClass, SymbolBadge } from "@/components/screen";
import { isExpired } from "@/lib/approvals/expiry";
import { db } from "@/lib/db";
import { DEMO_BENCHMARK } from "@/lib/demo/agent-seed";
import { env, isDemoDatabase } from "@/lib/env";
import { etWhen } from "@/lib/format";
import { monthStatus, points, verdictText } from "@/lib/picks/describe";
import { PICKS_V1, REASONS, SALE_REASONS, type Reason } from "@/lib/picks/policy";
import { groupOf, loadPicks, type PickGroup, type ScoredPick } from "@/lib/picks/score";
import { LogPickForm, SaleForm, UndoForm } from "./PickForms";

export const metadata: Metadata = { title: "Picks · Dawn" };

export default function PicksPage() {
  return <Suspense fallback={<p aria-busy="true">Loading your picks...</p>}><Picks /></Suspense>;
}

async function Picks() {
  await connection();
  const now = new Date();
  const { picks, judgement } = await loadPicks(db, now, isDemoDatabase(env.DATABASE_URL) ? DEMO_BENCHMARK : PICKS_V1.benchmark);
  const live = picks.filter((p) => !p.withdrawnAt), sold = live.filter((p) => p.soldAt);
  const groups = [
    groupOf("All picks", live), groupOf("Really bought", live.filter((p) => p.bought)), groupOf("Ideas only", live.filter((p) => !p.bought)),
    ...(Object.keys(REASONS) as Reason[]).map((r) => groupOf(REASONS[r], live.filter((p) => p.reason === r))).filter((g) => g.picks > 0),
  ];
  return (
    <div className="flex flex-col gap-7">
      <h1 className="text-[40px] font-light tracking-tight">Picks</h1>
      <p className="text-sm text-muted-foreground">Stocks you picked yourself, scored against SPY and against stocks that move about as much. Nothing is bought or sold here, and the agent never sees them.</p>

      <Panel title="Log a pick" labelledBy="log">
        <p className="text-sm text-muted-foreground">Log every stock you&apos;d seriously buy, when you have the idea, even if you don&apos;t buy it. You can&apos;t change a pick later. Scoring starts at that day&apos;s market close, or the next trading day&apos;s if it&apos;s after hours.</p>
        <LogPickForm />
      </Panel>

      <Panel title="How they're doing" labelledBy="results">
        {live.length === 0 ? <Empty title="No picks yet">Scores show here about a month after each pick.</Empty> : (
          <>
            <p className="text-sm" data-testid="picks-verdict">{verdictText(judgement)}</p>
            <GroupTable groups={groups} />
            {sold.length > 0 && <SalesTable sold={sold} />}
          </>
        )}
        <p className="text-xs text-muted-foreground">
          Each pick is measured from the close on its first day to the close {PICKS_V1.days} trading days later, in percentage points. Similar stocks are the {PICKS_V1.similar} watched ones that moved about as much a day before the pick. No costs, dividends or position sizes. Reasons compared one by one will differ by luck.
        </p>
      </Panel>

      <Panel title="Your picks" labelledBy="picks">
        {picks.length === 0 ? <Empty title="Nothing logged yet">Your picks stay here for good, including ones you withdraw.</Empty> : (
          <ul className="flex flex-col divide-y divide-muted-foreground/10">{picks.map((p) => <PickItem key={p.id} pick={p} now={now} />)}</ul>
        )}
      </Panel>
    </div>
  );
}

/** The note under the tables says these are percentage points, which leaves room on a phone. */
function Cell({ value }: { value: number | null }) {
  return <td className={`px-3 py-2 whitespace-nowrap ${value === null ? "text-muted-foreground" : pnlClass(value)}`}>{points(value)?.replace(" points", "") ?? "—"}</td>;
}

const head = (labels: string[]) => <thead><tr>{labels.map((h) => <th key={h} scope="col" className="px-3 py-2 text-left font-medium">{h}</th>)}</tr></thead>;

function GroupTable({ groups }: { groups: PickGroup[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="sr-only">Average one-month result of your picks</caption>
        {head(["Picks", "Logged", "Scored", "Against SPY", "Against similar stocks"])}
        <tbody>{groups.map((g) => (
          <tr key={g.label}>
            <th scope="row" className="px-3 py-2 text-left font-normal">{g.label}</th><td className="px-3 py-2">{g.picks}</td><td className="px-3 py-2">{g.scored}</td>
            <Cell value={g.spy} /><Cell value={g.similar} />
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function SalesTable({ sold }: { sold: ScoredPick[] }) {
  const average = (of: (p: ScoredPick) => number | null) => {
    const known = sold.map(of).filter((x): x is number => x !== null);
    return { n: known.length, mean: known.length ? known.reduce((a, b) => a + b, 0) / known.length : null };
  };
  const rows = [["While you held it", average((p) => p.held)], ["The month after you sold", average((p) => p.afterSale)]] as const;
  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="px-3 pb-1 text-left text-sm font-medium">Your sales</caption>
          {head(["Stock against SPY", "Scored", "Average"])}
          <tbody>{rows.map(([label, a]) => <tr key={label}><th scope="row" className="px-3 py-2 text-left font-normal">{label}</th><td className="px-3 py-2">{a.n} of {sold.length}</td><Cell value={a.mean} /></tr>)}</tbody>
        </table>
      </div>
      <p className="px-3 text-xs text-muted-foreground">If the stock did worse than SPY after you sold, selling was the better choice.</p>
    </div>
  );
}

function PickItem({ pick, now }: { pick: ScoredPick; now: Date }) {
  const open = !pick.withdrawnAt && !pick.soldAt;
  return (
    <li className="flex flex-col gap-3 py-5 first:pt-1 last:pb-1 sm:flex-row sm:gap-4" data-testid={`pick-${pick.id}`}>
      <SymbolBadge symbol={pick.symbol} />
      <div className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
        <p className="font-medium">{pick.symbol} · {REASONS[pick.reason] ?? pick.reason} · {pick.bought ? "bought" : "idea"}</p>
        <p className="text-xs text-muted-foreground">Logged {etWhen(pick.createdAt, now)}{pick.soldAt && ` · sold ${etWhen(pick.soldAt, now)} (${pick.saleReason ? SALE_REASONS[pick.saleReason] : "no reason"})`}</p>
        <p className="whitespace-pre-wrap break-words">{pick.note}</p>
        <p>{monthStatus(pick)}</p>
        {pick.quarter.spy !== null && <p className="text-muted-foreground">After three months: {points(pick.quarter.spy)} against SPY{pick.quarter.similar !== null && `, ${points(pick.quarter.similar)} against similar stocks`}.</p>}
        {pick.held !== null && <p className="text-muted-foreground">While you held it: {points(pick.held)} against SPY.{pick.afterSale !== null && ` The month after you sold: ${points(pick.afterSale)}.`}</p>}
        {pick.similarTo && <p className="text-xs text-muted-foreground">Compared with {pick.similarTo.join(", ")}.</p>}
        {open && (
          <div className="flex flex-wrap items-start gap-3">
            <SaleForm id={pick.id} symbol={pick.symbol} />
            {!isExpired(pick.createdAt, now) && <UndoForm id={pick.id} symbol={pick.symbol} />}
          </div>
        )}
      </div>
    </li>
  );
}
