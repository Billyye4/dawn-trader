"use client";

import { useEffect, useRef, useState } from "react";
import { CandlestickSeries, HistogramSeries, type IChartApi, type Time } from "lightweight-charts";
import { Choice } from "@/components/charts/Choice";
import { ClockLine } from "@/components/charts/ClockLine";
import { dawnChart, followTheme } from "@/components/charts/theme";
import type { Candle } from "@/lib/dashboard/markets";
import { CANDLE_SPANS, spanStart, type CandleSpan, type DayLine } from "@/lib/dashboard/spans";
import { money, signedMoney, signedPercent } from "@/lib/format";

// A symbol's chart, drawn by TradingView Lightweight Charts in the active Dawn
// theme: daily or weekly candles with volume, or one day's price as a line.
// Gains and losses keep the shared green and red.

const KINDS = ["Daily", "Weekly"] as const;
type Kind = (typeof KINDS)[number];
const SPAN_LABELS = ["1D", ...CANDLE_SPANS.map((s) => s.label)] as const;

const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const dayText = (time: string) => date.format(new Date(`${time}T00:00:00Z`));
const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const weekdayText = (time: string) => weekday.format(new Date(`${time}T00:00:00Z`));

interface CandleData {
  symbol: string;
  daily: Candle[];
  weekly: Candle[];
  weekUnfinished: boolean;
}

export function SymbolChart({ day, ...candles }: CandleData & { day: DayLine | null }) {
  const [kind, setKind] = useState<Kind>("Daily");
  const [span, setSpan] = useState<(typeof SPAN_LABELS)[number]>("6M");
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {span === "1D" ? <DayText day={day} /> : <Choice label="Candles" options={KINDS} value={kind} onChange={setKind} />}
        <Choice label="Chart range" options={SPAN_LABELS} value={span} onChange={setSpan} />
      </div>
      {span !== "1D" && <Candles {...candles} kind={kind} span={span} />}
      {span === "1D" && day && day.points.length > 1 && (
        <ClockLine
          points={day.points}
          base={day.previousClose}
          label={`${candles.symbol} price on ${weekdayText(day.day)}, from ${money(day.points[0].value)} to ${money(day.points[day.points.length - 1].value)}`}
          className="h-[340px]"
        />
      )}
      {span === "1D" && day && day.points.length > 1 && (
        <p className="text-sm text-muted-foreground">
          From the prices Dawn saves, about every 15 minutes in market hours.{day.previousClose !== null && ` The dashed line is the previous close, ${money(day.previousClose)}.`}
        </p>
      )}
    </div>
  );
}

function DayText({ day }: { day: DayLine | null }) {
  return (
    <p aria-live="polite" className="text-sm text-muted-foreground" data-testid="day-change">
      {!day || day.points.length < 2 ? (
        "Not enough prices saved for a day's line yet."
      ) : day.change ? (
        <><span className="font-medium text-foreground">{signedMoney(day.change.amount)} · {signedPercent(day.change.fraction)}</span> on {weekdayText(day.day)}</>
      ) : (
        weekdayText(day.day)
      )}
    </p>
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
    const series = api.addSeries(CandlestickSeries, { borderVisible: false });
    const volume = api.addSeries(HistogramSeries, { priceScaleId: "volume", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    api.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    series.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } });
    series.setData(candles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
    const stop = followTheme(api, pr, (k) => {
      series.applyOptions({ upColor: k.gain, downColor: k.loss, wickUpColor: k.gain, wickDownColor: k.loss, priceLineColor: k.sun });
      volume.setData(candles.map((b) => ({ time: b.time, value: b.volume, color: b.close >= b.open ? k.gainSoft : k.lossSoft })));
    });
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
      {kind === "Weekly" && weekUnfinished && <p className="text-sm text-muted-foreground">The last candle is the week so far.</p>}
    </>
  );
}
