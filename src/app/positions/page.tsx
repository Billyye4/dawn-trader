import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { Empty, Panel, pnlClass, SymbolBadge } from "@/components/screen";
import { db } from "@/lib/db";
import { latestPositions, type PositionRow } from "@/lib/dashboard/today";
import { env } from "@/lib/env";
import { orderStatus } from "@/lib/execution/describe";
import { canSendOrders } from "@/lib/execution/make-broker";
import { isLost } from "@/lib/execution/track";
import { ago, etWhen, money, shares, signedMoney, signedPercent } from "@/lib/format";

import { NotSentForm } from "./NotSentForm";

export const metadata: Metadata = { title: "Positions · Dawn" };

// Positions: the latest portfolio snapshot (docs/DESIGN.md, "Positions") and
// the orders Dawn has sent. Exits join with the exit monitor.

export default function PositionsPage() {
  return (
    <Suspense fallback={<div aria-busy="true" aria-label="Loading" className="h-72 animate-pulse rounded-[22px] bg-card" />}>
      <Positions />
    </Suspense>
  );
}

async function Positions() {
  await connection();
  const now = new Date();
  const view = await latestPositions(db, now);
  if (!view) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-[40px] leading-none font-light tracking-tight">Positions</h1>
        <Empty title="No portfolio yet">
          The worker reads the account on its first run. Start it with <code>npm run worker</code>.
        </Empty>
        <Orders now={now} />
      </div>
    );
  }
  const invested = view.positions.reduce((n, p) => n + p.marketValue, 0);
  const known = view.positions.filter((p) => p.pnl !== null);
  const unrealized = known.reduce((n, p) => n + (p.pnl ?? 0), 0);

  return (
    <div className="flex flex-col gap-7">
      <section aria-label="Invested" className="flex flex-col gap-2.5">
        <span className="text-muted-foreground">Invested · as of {ago(view.ts, now)}</span>
        <h1 className="text-[56px] leading-none font-light tracking-[-0.03em]">{money(invested)}</h1>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {known.length > 0 && (
            <span>
              Unrealized <span className={pnlClass(unrealized)}>{signedMoney(unrealized)}</span>
            </span>
          )}
          <span>Cash {money(view.cash)}</span>
          <span>Buying power {money(view.buyingPower)}</span>
          <span>Account {money(view.accountValue)}</span>
        </div>
      </section>

      <Panel title="Open positions" labelledBy="open" action={<span className="text-sm text-muted-foreground">{view.positions.length}</span>}>
        {view.positions.length === 0 ? (
          <Empty title="No open positions">Positions show here once the account holds shares.</Empty>
        ) : (
          <ul className="flex flex-col">
            {view.positions.map((p) => (
              <PositionItem key={p.symbol} p={p} accountValue={view.accountValue} />
            ))}
          </ul>
        )}
      </Panel>

      <Orders now={now} />
    </div>
  );
}

const SHOWN = 20;

/** Every order Dawn sent, newest first, with what happened to it. */
async function Orders({ now }: { now: Date }) {
  // An order that needs you is shown however old it is.
  const include = { events: { orderBy: { id: "asc" } } } as const;
  const [waiting, finished] = await Promise.all([
    db.order.findMany({ where: { finishedAt: null }, orderBy: { id: "desc" }, include }),
    db.order.findMany({ where: { finishedAt: { not: null } }, orderBy: { id: "desc" }, take: SHOWN, include }),
  ]);
  const orders = [...waiting, ...finished];
  const canSend = canSendOrders(env);
  return (
    <Panel title="Orders" labelledBy="orders">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {canSend
          ? "These go to a pretend broker, because this is the demo. Selling at a stop or target comes later, with the exit monitor."
          : "Dawn can't place orders yet. Once it can, every order shows here with its status, and the exit monitor sells at each position's stop or target."}
      </p>
      {orders.length > 0 && (
        <ul className="flex flex-col gap-3">
          {orders.map((o) => (
            <li key={o.id} className="flex flex-col gap-2 rounded-2xl bg-background/60 px-4 py-3 text-sm" data-testid="order">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-medium">
                  Buy {o.quantity} {o.symbol} at {money(o.limitCents / 100)} or less
                </span>
                <span className="text-muted-foreground">{etWhen(o.startedAt, now)}</span>
                <span className={`ml-auto ${o.problem && !o.finishedAt ? "text-loss" : ""}`} data-testid="order-status">{orderStatus(o, now)}</span>
              </div>
              {o.filledQty > 0 && o.avgFillPrice !== null && (
                <p className="text-muted-foreground">
                  Bought {o.filledQty} at {money(o.avgFillPrice)} on average · stop {money(o.stopCents / 100)} · target {money(o.targetCents / 100)}
                </p>
              )}
              {o.problem && <p className={o.finishedAt ? "text-muted-foreground" : "text-loss"}>{o.problem}</p>}
              {isLost(o, now) && <NotSentForm id={o.id} />}
              <details>
                <summary className="cursor-pointer text-muted-foreground">What happened</summary>
                <ol className="mt-2 flex flex-col gap-1">
                  {o.events.map((e) => (
                    <li key={e.id} className="flex flex-wrap gap-x-2">
                      <span className="text-muted-foreground">{etWhen(e.at, now)}</span>
                      <span>{e.detail}</span>
                    </li>
                  ))}
                </ol>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function PositionItem({ p, accountValue }: { p: PositionRow; accountValue: number }) {
  const weight = accountValue > 0 ? p.marketValue / accountValue : 0;
  return (
    <li className="flex flex-wrap items-center gap-x-3.5 gap-y-2 py-2.5">
      <SymbolBadge symbol={p.symbol} />
      <span className="flex min-w-36 flex-1 flex-col">
        <span className="font-medium">{p.symbol}</span>
        <span className="text-sm text-muted-foreground">
          {shares(p.quantity)} {p.quantity === 1 ? "share" : "shares"}
          {p.avgCost !== null ? ` · avg ${money(p.avgCost)}` : " · cost still settling"}
        </span>
      </span>
      <span className="flex w-28 flex-col items-end text-sm">
        <span className="text-muted-foreground">Price</span>
        <span className="text-base text-foreground">{money(p.price)}</span>
      </span>
      <span className="flex w-28 flex-col items-end text-sm">
        <span className="text-muted-foreground">{(weight * 100).toFixed(1)}% of account</span>
        <span className="text-base text-foreground">{money(p.marketValue)}</span>
      </span>
      <span className="flex w-32 flex-col items-end text-sm">
        <span className="text-muted-foreground">Unrealized</span>
        {p.pnl === null || p.pnlFraction === null ? (
          <span className="text-base text-muted-foreground">—</span>
        ) : (
          <span className={`text-base ${pnlClass(p.pnl)}`}>
            {signedMoney(p.pnl)} <span className="text-sm">{signedPercent(p.pnlFraction, 1)}</span>
          </span>
        )}
      </span>
    </li>
  );
}
