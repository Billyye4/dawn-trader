"use client";

import { useEffect, useRef, useState } from "react";
import type { IChartApi, Time } from "lightweight-charts";
import { addCandles } from "@/components/charts/candles";
import { ChartCredit } from "@/components/charts/ChartCredit";
import { Choice } from "@/components/charts/Choice";
import { DAY_KINDS, DayChart, type DayKind, DayText } from "@/components/charts/DayChart";
import { dawnChart, followTheme } from "@/components/charts/theme";
import { WeekChart, WeekText } from "@/components/charts/WeekChart";
import type { Candle } from "@/lib/dashboard/markets";
import { CANDLE_SPANS, spanStart, type CandleSpan, type DayLine, type DaySlot, type WeekCandles } from "@/lib/dashboard/spans";

// A symbol's chart, drawn by TradingView Lightweight Charts in the active Dawn
// theme: daily or weekly candles with volume, one day as 15-minute candles or
// a line (DayChart.tsx), or the past week as 15-minute candles (WeekChart.tsx).
// Gains and losses keep the shared green and red.

const KINDS = ["Daily", "Weekly"] as const;
type Kind = (typeof KINDS)[number];
const SPAN_LABELS = ["1D", "1W", ...CANDLE_SPANS.map((s) => s.label)] as const;

const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const dayText = (time: string) => date.format(new Date(`${time}T00:00:00Z`));

interface CandleData {
  symbol: string;
  daily: Candle[];
  weekly: Candle[];
  weekUnfinished: boolean;
}

export function SymbolChart({ day, daySlots, week, ...candles }: CandleData & { day: DayLine | null; daySlots: DaySlot[]; week: WeekCandles | null }) {
  const [kind, setKind] = useState<Kind>("Daily");
  const [dayKind, setDayKind] = useState<DayKind>("Candles");
  const [span, setSpan] = useState<(typeof SPAN_LABELS)[number]>("6M");
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {span !== "1D" && span !== "1W" && <Choice label="Candles" options={KINDS} value={kind} onChange={setKind} />}
        {span === "1D" && daySlots.length > 0 && <Choice label="Day chart" options={DAY_KINDS} value={dayKind} onChange={setDayKind} />}
        {span === "1D" && daySlots.length === 0 && <DayText day={day} slots={daySlots} />}
        {span === "1W" && <WeekText week={week} />}
        <Choice label="Chart range" options={SPAN_LABELS} value={span} onChange={setSpan} />
      </div>
      {span !== "1D" && span !== "1W" && <Candles {...candles} kind={kind} span={span} />}
      {span === "1D" && daySlots.length > 0 && <DayText day={day} slots={daySlots} />}
      {span === "1D" && day && <DayChart symbol={candles.symbol} day={day} slots={daySlots} kind={dayKind} />}
      {span === "1W" && week && <WeekChart symbol={candles.symbol} week={week} />}
    </div>
  );
}

function Candles({ symbol, daily, weekly, weekUnfinished, kind, span }: CandleData & { kind: Kind; span: CandleSpan }) {
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const chart = useRef<IChartApi>(null);
  const candles = kind === "Daily" ? daily : weekly;

  useEffect(() => {
    const pr = probe.current;
    if (!box.current || !pr) return;
    const week = kind === "Weekly" ? "Week of " : "";
    const api = dawnChart(box.current, pr, { localization: { timeFormatter: (t: Time) => week + dayText(String(t)) } });
    const stop = followTheme(api, pr, addCandles(api, candles).paint);
    chart.current = api;
    return () => {
      stop();
      chart.current = null;
      api.remove();
    };
  }, [candles, kind]);

  useEffect(() => {
    chart.current?.timeScale().setVisibleLogicalRange({ from: spanStart(candles, span), to: candles.length - 1 + 2 });
  }, [span, candles, kind]);

  const last = candles.at(-1);
  return (
    <>
      <span ref={probe} aria-hidden="true" className="hidden" />
      <div
        ref={box}
        role="img"
        aria-label={`${symbol} ${kind.toLowerCase()} candles${last ? `, last close ${last.close.toFixed(2)} ${kind === "Weekly" ? "in the week of" : "on"} ${dayText(last.time)}` : ""}`}
        className="h-[340px] w-full"
      />
      <ChartCredit />
      {kind === "Weekly" && weekUnfinished && <p className="text-sm text-muted-foreground">The last candle is the week so far.</p>}
    </>
  );
}
