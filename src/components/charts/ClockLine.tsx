"use client";

import { useEffect, useRef } from "react";
import { AreaSeries, LineStyle, TickMarkType, type Time } from "lightweight-charts";
import type { TimePoint } from "@/lib/dashboard/spans";
import { money } from "@/lib/format";
import { dawnChart, followTheme } from "./theme";

// A line of dollar values over time, all of it always in view. Times arrive
// already in market time (clock.ts), so they're formatted as UTC here.

const clock = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" });
const dayAndClock = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const when = (time: Time) => (typeof time === "number" ? `${dayAndClock.format(time * 1000)} ET` : day.format(new Date(`${time}T00:00:00Z`)));

export function ClockLine({ points, label, base = null, className }: { points: readonly TimePoint[]; label: string; /** A value to mark with a dashed line. */ base?: number | null; className: string }) {
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const pr = probe.current;
    if (!box.current || !pr) return;
    const api = dawnChart(box.current, pr, {
      localization: { timeFormatter: when, priceFormatter: money },
      timeScale: {
        timeVisible: true,
        // Null leaves days, months and years to the library.
        tickMarkFormatter: (time: Time, type: TickMarkType) => (typeof time === "number" && type === TickMarkType.Time ? clock.format(time * 1000) : null),
      },
      // The whole span is always in view, so a swipe or the wheel moves the page.
      handleScroll: false,
      handleScale: false,
    });
    const line = api.addSeries(AreaSeries, {
      lineWidth: 2,
      priceLineVisible: false,
      // Keeps the dashed line in view when the price has moved away from it.
      ...(base === null ? {} : {
        autoscaleInfoProvider: (own: () => { priceRange: { minValue: number; maxValue: number } | null } | null) => {
          const range = own()?.priceRange;
          return range ? { priceRange: { minValue: Math.min(range.minValue, base), maxValue: Math.max(range.maxValue, base) } } : null;
        },
      }),
    });
    line.setData(points.map((p) => ({ time: p.time as Time, value: p.value })));
    line.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.08 } });
    const dashes = base === null ? null : line.createPriceLine({ price: base, lineWidth: 1, lineStyle: LineStyle.LargeDashed, axisLabelVisible: false });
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
    </>
  );
}
