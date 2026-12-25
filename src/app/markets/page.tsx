import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { AreaLine } from "@/components/charts/AreaLine";
import { Empty, Panel, pnlClass, SymbolBadge } from "@/components/screen";
import { db } from "@/lib/db";
import { dailyCandles, watchlistRows, weeklyCandles, weekUnfinished, type WatchRow } from "@/lib/dashboard/markets";
import { dayCandles, weekCandles } from "@/lib/dashboard/day-candles";
import { dayLine } from "@/lib/dashboard/day-line";
import { ago, money, signedMoney, signedPercent } from "@/lib/format";
import { symbolSchema } from "@/lib/ingest/types";
import { SymbolChart } from "./SymbolChart";
import { AddSymbolForm, RemoveSymbolButton } from "./WatchlistForms";

export const metadata: Metadata = { title: "Markets · Dawn" };

// Markets: the selected symbol's chart, then the watchlist (docs/DESIGN.md,
// "Markets"). The selection lives in the URL (?symbol=SPY), so it survives a
// reload and the back button works. Scores join in phase 3.

export default function MarketsPage({ searchParams }: PageProps<"/markets">) {
  return (
    <Suspense fallback={<MarketsSkeleton />}>
      <Markets searchParams={searchParams} />
    </Suspense>
  );
}

async function Markets({ searchParams }: { searchParams: PageProps<"/markets">["searchParams"] }) {
  await connection();
  const now = new Date();
  const params = await searchParams;
  const asked = typeof params.symbol === "string" ? params.symbol.toUpperCase() : null;
  const rows = await watchlistRows(db, now);
  const selected = rows.find((r) => r.symbol === asked) ?? rows[0] ?? null;
  const notWatched = asked !== null && symbolSchema.safeParse(asked).success && !rows.some((r) => r.symbol === asked);

  return (
    <div className="flex flex-col gap-7">
      {selected ? (
        <SelectedSymbol row={selected} now={now} />
      ) : (
        <h1 className="text-[40px] leading-none font-light tracking-tight">Markets</h1>
      )}
      {notWatched && (
        <p role="status" className="text-sm text-muted-foreground">
          {asked} isn&apos;t on the watchlist. Add it below to start collecting its prices.
        </p>
      )}

      <Panel title="Watchlist" labelledBy="watchlist" action={<span className="text-sm text-muted-foreground">{rows.length} symbols</span>}>
        <AddSymbolForm />
        {rows.length === 0 ? (
          <Empty title="No symbols yet">
            Add a symbol above. While the worker is running, it fetches three years of daily bars within a minute, then keeps quotes fresh.
          </Empty>
        ) : (
          <ul className="flex flex-col">
            {rows.map((row) => (
              <WatchlistRow key={row.symbol} row={row} current={row.symbol === selected?.symbol} />
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

async function SelectedSymbol({ row, now }: { row: WatchRow; now: Date }) {
  const [candles, day, week] = await Promise.all([dailyCandles(db, row.symbol, now), dayLine(db, row.symbol, now), weekCandles(db, row.symbol, now)]);
  const daySlots = day ? await dayCandles(db, row.symbol, day.day, now) : [];
  return (
    <section aria-label={`${row.symbol} chart`} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2.5">
        <span className="text-muted-foreground">
          {row.symbol}
          {row.name ? ` · ${row.name}` : ""}
        </span>
        <h1 className="text-[56px] leading-none font-light tracking-[-0.03em]">
          <span className="sr-only">{row.symbol} </span>
          {row.price === null ? "—" : money(row.price)}
        </h1>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
          {row.change && (
            <span
              className={`rounded-full px-2.5 py-1 font-medium ${pnlClass(row.change.amount)} ${
                row.change.amount > 0 ? "bg-gain/12" : row.change.amount < 0 ? "bg-loss/12" : "bg-accent"
              }`}
            >
              {signedMoney(row.change.amount)} · {signedPercent(row.change.fraction)}
            </span>
          )}
          {row.priceAt && <span className="text-muted-foreground">as of {ago(row.priceAt, now)}</span>}
        </div>
      </div>
      {candles.length >= 2 ? (
        <SymbolChart symbol={row.symbol} day={day} daySlots={daySlots} week={week} daily={candles} weekly={weeklyCandles(candles)} weekUnfinished={weekUnfinished(candles)} />
      ) : (
        <Empty title="No daily bars yet">
          While the worker is running, it fetches three years of bars for {row.symbol} within a minute.
        </Empty>
      )}
    </section>
  );
}

function WatchlistRow({ row, current }: { row: WatchRow; current: boolean }) {
  return (
    <li className={`flex items-center gap-3.5 rounded-2xl px-2 py-2 ${current ? "bg-accent/60" : ""}`}>
      <Link
        href={`/markets?symbol=${encodeURIComponent(row.symbol)}`}
        aria-current={current ? "true" : undefined}
        scroll={false}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SymbolBadge symbol={row.symbol} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">{row.symbol}</span>
          <span className="truncate text-sm text-muted-foreground">
            {row.name ?? (row.bars === 0 ? "Waiting for the first refresh" : `${row.bars} daily bars`)}
          </span>
        </span>
        <span className="hidden w-32 sm:block">
          <AreaLine
            values={row.closes}
            height={36}
            color={row.change && row.change.amount < 0 ? "var(--dawn-loss)" : "var(--dawn-sun)"}
            label={`${row.symbol} over the last 30 days`}
          />
        </span>
        <span className="flex w-28 flex-col items-end">
          <span>{row.price === null ? "—" : money(row.price)}</span>
          {row.change ? (
            <span className={`text-sm ${pnlClass(row.change.amount)}`}>{signedPercent(row.change.fraction)}</span>
          ) : (
            <span className="text-sm text-muted-foreground">—</span>
          )}
        </span>
      </Link>
      <RemoveSymbolButton symbol={row.symbol} />
    </li>
  );
}

function MarketsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="flex animate-pulse flex-col gap-7">
      <div className="h-14 w-60 rounded-2xl bg-card" />
      <div className="h-[340px] rounded-[22px] bg-card/60" />
      <div className="h-72 rounded-[22px] bg-card" />
    </div>
  );
}
