import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { Empty, Panel, pnlClass, SymbolBadge } from "@/components/screen";
import { db } from "@/lib/db";
import { latestPositions, type PositionRow } from "@/lib/dashboard/today";
import { ago, money, shares, signedMoney, signedPercent } from "@/lib/format";

export const metadata: Metadata = { title: "Positions · Dawn" };

// Positions: the latest portfolio snapshot (docs/DESIGN.md, "Positions").
// Stops, targets, and orders join in phase 5, when Dawn can place orders.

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

      <Panel title="Orders and exits" labelledBy="orders">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Dawn can&apos;t place orders yet. In phase 5 each position gets a stop and a target, the exit monitor
          watches them, and every order shows here with its status.
        </p>
      </Panel>
    </div>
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
