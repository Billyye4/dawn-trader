"use client";

import { useEffect, useRef } from "react";
import type { Time } from "lightweight-charts";
import type { DaySlot } from "@/lib/dashboard/spans";
import { addCandles, type CandleRow } from "./candles";
import { dashedAt, keepInView, MARKET_CLOCK } from "./market-clock";
import { dawnChart, followTheme } from "./theme";

/** One trading day of 15-minute candles, from the open to the close, filling in from the left. */
export function DayCandles({ slots, label, base = null, className }: { slots: readonly DaySlot[]; label: string; /** A value to mark with a dashed line. */ base?: number | null; className: string }) {
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const pr = probe.current;
    if (!box.current || !pr) return;
    const api = dawnChart(box.current, pr, MARKET_CLOCK);
    const { series, paint } = addCandles(api, slots as readonly CandleRow<Time>[]);
    const dashes = base === null ? null : series.createPriceLine(dashedAt(base));
    if (base !== null) series.applyOptions({ autoscaleInfoProvider: keepInView(base) });
    const stop = followTheme(api, pr, (k) => {
      paint(k);
      dashes?.applyOptions({ color: k.text });
    });
    const fit = () => api.timeScale().setVisibleLogicalRange({ from: -0.5, to: slots.length - 0.5 });
    fit();
    api.timeScale().subscribeSizeChange(fit); // a wider window, or a turned phone
    return () => {
      stop();
      api.remove();
    };
  }, [slots, base]);

  return (
    <>
      <span ref={probe} aria-hidden="true" className="hidden" />
      <div ref={box} role="img" aria-label={label} className={`w-full ${className}`} />
    </>
  );
}
