"use client";

import { useEffect, useRef } from "react";
import { AreaSeries, type Time } from "lightweight-charts";
import type { TimePoint } from "@/lib/dashboard/spans";
import { ChartCredit } from "./ChartCredit";
import { dashedAt, keepInView, MARKET_CLOCK } from "./market-clock";
import { dawnChart, followTheme } from "./theme";

// A line of dollar values over time, all of it always in view.

export function ClockLine({ points, label, base = null, className }: { points: readonly TimePoint[]; label: string; /** A value to mark with a dashed line. */ base?: number | null; className: string }) {
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const pr = probe.current;
    if (!box.current || !pr) return;
    const api = dawnChart(box.current, pr, MARKET_CLOCK);
    const line = api.addSeries(AreaSeries, {
      lineWidth: 2,
      priceLineVisible: false,
      ...(base === null ? {} : { autoscaleInfoProvider: keepInView(base) }),
    });
    line.setData(points.map((p) => ({ time: p.time as Time, value: p.value })));
    line.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.08 } });
    const dashes = base === null ? null : line.createPriceLine(dashedAt(base));
    const stop = followTheme(api, pr, (k) => {
      line.applyOptions({ lineColor: k.sun, topColor: k.sunSoft, bottomColor: k.sunClear });
      dashes?.applyOptions({ color: k.text });
    });
    const fit = () => api.timeScale().fitContent();
    fit();
    api.timeScale().subscribeSizeChange(fit); // a wider window, or a turned phone
    return () => {
      stop();
      api.remove();
    };
  }, [points, base]);

  return (
    <>
      <span ref={probe} aria-hidden="true" className="hidden" />
      <div ref={box} role="img" aria-label={label} className={`w-full ${className}`} />
      <ChartCredit />
    </>
  );
}
