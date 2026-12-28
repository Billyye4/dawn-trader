import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { Empty, Panel, pnlClass, SymbolBadge } from "@/components/screen";
import { db } from "@/lib/db";
import { latestPositions, type PositionRow } from "@/lib/dashboard/today";
import { env, isDemoDatabase } from "@/lib/env";
import { boughtWhen, exitStatus, orderStatus, orderTitle, placeBetween, splitLines } from "@/lib/execution/describe";
import { leftovers, openEntries, type OpenEntry } from "@/lib/execution/entries";
import { canSendOrders } from "@/lib/execution/make-broker";
import { isLost } from "@/lib/execution/track";
import { ago, etWhen, money, shares, signedMoney, signedPercent } from "@/lib/format";
import { readKillSwitch } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { priceAfter } from "@/lib/splits/ratio";
import { loadSplits, ratioSince } from "@/lib/splits/store";

import { WORKER_START } from "@/lib/worker/heartbeat";
import { NotSentForm } from "./NotSentForm";

export const metadata: Metadata = { title: "Positions · Dawn" };

// Positions: the latest portfolio snapshot (docs/DESIGN.md, "Positions") and
// the orders Dawn has sent. Stocks Dawn bought show their stop and target, and
// what the exit monitor last found (src/lib/execution/exits.ts).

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
  const [view, open, parts, stopped] = await Promise.all([latestPositions(db, now), openEntries(db), leftovers(db), readKillSwitch(db)]);
  if (!view) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-[40px] leading-none font-light tracking-tight">Positions</h1>
        <Empty title="No portfolio yet">
          The worker reads the account on its first run. Start it with <code>{WORKER_START}</code>.
        </Empty>
        <Orders now={now} />
      </div>
    );
  }
  const invested = view.positions.reduce((n, p) => n + p.marketValue, 0);
  const known = view.positions.filter((p) => p.pnl !== null);
  const unrealized = known.reduce((n, p) => n + (p.pnl ?? 0), 0);
  const state: MonitorState = { canSell: canSendOrders(env), halted: stopped.exitsHalted, marketOpen: isDemoDatabase(env.DATABASE_URL) || sessionLabel(now).open };
  const missing = open.filter((e) => !view.positions.some((p) => p.symbol === e.entry.symbol));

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
        {open.length > 0 && <MonitorLine open={open} state={state} now={now} />}
        {view.positions.length === 0 ? (
          <Empty title="No open positions">Positions show here once the account holds shares.</Empty>
        ) : (
          <ul className="flex flex-col">
            {view.positions.map((p) => (
              <PositionItem key={p.symbol} p={p} accountValue={view.accountValue} open={open.filter((e) => e.entry.symbol === p.symbol)} part={parts.find((l) => l.symbol === p.symbol)?.quantity ?? 0} state={state} now={now} />
            ))}
          </ul>
        )}
        {missing.map(({ entry, remaining }) => (
          <p key={entry.id} className="text-sm text-loss">
            Dawn bought {shares(remaining)} {entry.symbol} that the last account reading doesn&apos;t show, so it can&apos;t sell {remaining === 1 ? "it" : "them"}.
          </p>
        ))}
      </Panel>

      <Orders now={now} />
    </div>
  );
}

const SHOWN = 20;

/** Every order Dawn sent, newest first, with what happened to it. */
async function Orders({ now }: { now: Date }) {
  // An order that needs you is shown however old it is.
  const include = { events: { orderBy: { id: "asc" } }, entry: true } as const;
  const [waiting, finished] = await Promise.all([
    db.order.findMany({ where: { finishedAt: null }, orderBy: { id: "desc" }, include }),
    db.order.findMany({ where: { finishedAt: { not: null } }, orderBy: { id: "desc" }, take: SHOWN, include }),
  ]);
  const orders = [...waiting, ...finished];
  const splits = await loadSplits(db, orders.map((o) => o.symbol));
  const canSend = canSendOrders(env);
  return (
    <Panel title="Orders" labelledBy="orders">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {canSend
          ? "These go to a pretend broker, because this is the demo. Dawn buys what you approve and leaves a stop at the broker for it. It sells by itself at each target, or on trading day 20."
          : "Dawn can't place orders yet. Once it can, every buy and sale shows here with its status."}
      </p>
      {orders.length > 0 && (
        <ul className="flex flex-col gap-3">
          {orders.map((o) => (
            <li key={o.id} className="flex flex-col gap-2 rounded-2xl bg-background/60 px-4 py-3 text-sm" data-testid="order">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-medium">{orderTitle(o)}</span>
                <span className="text-muted-foreground">{etWhen(o.startedAt, now)}</span>
                <span className={`ml-auto ${o.problem && !o.finishedAt ? "text-loss" : ""}`} data-testid="order-status">{orderStatus(o, now)}</span>
              </div>
              {o.filledQty > 0 && o.avgFillPrice !== null && (
                <p className="text-muted-foreground">
                  {o.side === "sell" ? "Sold" : "Bought"} {o.filledQty} at {money(o.avgFillPrice)} on average
                  {o.side === "sell" && typeof o.entry?.avgFillPrice === "number" &&
                    ` · bought at ${money(priceAfter(Math.round(o.entry.avgFillPrice * 100), ratioSince(splits, o.symbol, o.entry.startedAt, o.startedAt)) / 100)}`}
                  {" "}· stop {money(o.stopCents / 100)} · target {money(o.targetCents / 100)}
                </p>
              )}
              {o.problem && <p className={o.finishedAt ? "text-muted-foreground" : "text-loss"}>{o.problem}</p>}
              {isLost(o, now) && <NotSentForm id={o.id} sale={o.side === "sell"} />}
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

type MonitorState = Parameters<typeof exitStatus>[2];

/** When the exit monitor last compared prices with the stops and targets. */
function MonitorLine({ open, state, now }: { open: OpenEntry[]; state: MonitorState; now: Date }) {
  const checks = open.map((e) => e.check?.checkedAt?.getTime() ?? 0);
  // The oldest one: it says how long some stock has gone unchecked.
  const oldest = Math.min(...checks);
  return (
    <p className="text-sm text-muted-foreground" data-testid="monitor">
      {!state.canSell ? "Stops and targets aren't checked: Dawn can't place orders here."
        : state.halted ? "Dawn doesn't check prices: you halted everything."
        : `Prices ${oldest === 0 ? "haven't been checked yet" : `last checked ${ago(new Date(oldest), now)}`}.${state.marketOpen ? "" : " Checking starts again when the market opens."}`}
    </p>
  );
}

/** The stop and target of the shares Dawn bought, where the price sits between them, and what happens next. */
function ExitPlan({ open, state, price, now }: { open: OpenEntry; state: MonitorState; price: number; now: Date }) {
  const { entry, remaining, check, stopCents, targetCents } = open;
  const lastCents = check?.lastCents ?? Math.round(price * 100);
  const at = placeBetween(lastCents, stopCents, targetCents);
  const status = exitStatus(open, now, state);
  return (
    <div className="flex w-full flex-col gap-1.5 rounded-2xl bg-background/60 px-4 py-3 text-sm" data-testid="exit-plan">
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
        <span>Stop {money(stopCents / 100)}</span>
        <span className="order-last w-full text-muted-foreground sm:order-none sm:w-auto">Last check {money(lastCents / 100)}</span>
        <span>Target {money(targetCents / 100)}</span>
      </div>
      <div
        role="img" aria-label={`The price is ${Math.round(at * 100)}% of the way from the stop to the target.`}
        className="relative h-1.5 rounded-full bg-muted-foreground/20"
      >
        <span className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground" style={{ left: `${at * 100}%` }} />
      </div>
      <p className={status.warn ? "text-loss" : "text-muted-foreground"} data-testid="exit-status">
        {status.text} {remaining === 1 ? "1 share" : `${shares(remaining)} shares`} bought {boughtWhen(entry.startedAt, now)}.
      </p>
      {splitLines(open).map((line) => <p key={line} className="text-muted-foreground" data-testid="split">{line}</p>)}
    </div>
  );
}

function PositionItem({ p, accountValue, open, part, state, now }: { p: PositionRow; accountValue: number; open: OpenEntry[]; part: number; state: MonitorState; now: Date }) {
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
      {open.map((e) => <ExitPlan key={e.entry.id} open={e} state={state} price={p.price} now={now} />)}
      {part > 0 && (
        <p className="w-full text-sm text-muted-foreground" data-testid="leftover">
          A stock split left {shares(part)} of a share. Dawn only sells whole shares, so sell that part in the Robinhood app.
        </p>
      )}
      {open.length === 0 && part === 0 && <p className="w-full text-sm text-muted-foreground">Dawn didn&apos;t buy this, so it won&apos;t sell it.</p>}
    </li>
  );
}
