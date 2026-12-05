"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  type IChartApi,
  type ISeriesApi,
} from "lightweight-charts";
import type { Candle } from "@/lib/dashboard/markets";

// Daily candles with volume, drawn by TradingView Lightweight Charts. Colors
// come from the active Dawn theme and follow it when the theme or light/dark
// mode changes. Gains and losses keep the shared green and red.

const RANGES = [
  { label: "1M", bars: 21 },
  { label: "3M", bars: 63 },
  { label: "6M", bars: 126 },
  { label: "1Y", bars: 252 },
] as const;

/**
 * Resolves a CSS color (var(), light-dark(), color-mix()) to rgba(), which is
 * all the chart library parses: the probe element resolves the CSS, and
 * painting one canvas pixel turns any color space into RGB.
 */
function resolveColor(probe: HTMLElement, ctx: CanvasRenderingContext2D, css: string): string {
  probe.style.color = css;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = getComputedStyle(probe).color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

function themeColors(probe: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const c = (v: string) => resolveColor(probe, ctx, v);
  return {
    text: c("var(--dawn-muted)"),
    grid: c("color-mix(in oklab, var(--dawn-line) 45%, transparent)"),
    line: c("var(--dawn-line)"),
    gain: c("var(--dawn-gain)"),
    loss: c("var(--dawn-loss)"),
    gainSoft: c("color-mix(in oklab, var(--dawn-gain) 35%, transparent)"),
    lossSoft: c("color-mix(in oklab, var(--dawn-loss) 35%, transparent)"),
    sun: c("var(--dawn-sun)"),
  };
}

export function CandleChart({ symbol, candles }: { symbol: string; candles: Candle[] }) {
  const box = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const chart = useRef<IChartApi>(null);
  const [range, setRange] = useState<(typeof RANGES)[number]["label"]>("6M");

  useEffect(() => {
    const el = box.current;
    const pr = probe.current;
    if (!el || !pr) return;
    const colors = themeColors(pr);
    const api = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: colors.text,
        // The canvas needs real font names, not CSS variables.
        fontFamily: getComputedStyle(document.body).fontFamily,
        attributionLogo: true,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: colors.grid } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
      crosshair: { horzLine: { labelBackgroundColor: colors.line }, vertLine: { labelBackgroundColor: colors.line } },
      handleScroll: true,
      handleScale: true,
    });
    const candlesSeries: ISeriesApi<"Candlestick"> = api.addSeries(CandlestickSeries, {
      upColor: colors.gain,
      downColor: colors.loss,
      borderVisible: false,
      wickUpColor: colors.gain,
      wickDownColor: colors.loss,
      priceLineColor: colors.sun,
    });
    const volume: ISeriesApi<"Histogram"> = api.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    api.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    candlesSeries.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } });

    const paint = () => {
      const k = themeColors(pr);
      api.applyOptions({
        layout: { textColor: k.text },
        grid: { horzLines: { color: k.grid } },
        crosshair: { horzLine: { labelBackgroundColor: k.line }, vertLine: { labelBackgroundColor: k.line } },
      });
      candlesSeries.applyOptions({ upColor: k.gain, downColor: k.loss, wickUpColor: k.gain, wickDownColor: k.loss, priceLineColor: k.sun });
      volume.setData(
        candles.map((b) => ({ time: b.time, value: b.volume, color: b.close >= b.open ? k.gainSoft : k.lossSoft })),
      );
    };

    candlesSeries.setData(candles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
    paint();
    chart.current = api;

    const observer = new MutationObserver(paint);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-mode"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", paint);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", paint);
      chart.current = null;
      api.remove();
    };
  }, [candles]);

  useEffect(() => {
    const bars = RANGES.find((r) => r.label === range)?.bars ?? 126;
    chart.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, candles.length - bars), to: candles.length - 1 + 2 });
  }, [range, candles]);

  const last = candles.at(-1);
  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="Chart range" className="flex self-end rounded-full bg-background/60 p-1">
        {RANGES.map((r) => (
          <button
            key={r.label}
            type="button"
            aria-pressed={range === r.label}
            onClick={() => setRange(r.label)}
            className={`min-h-9 min-w-11 rounded-full px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              range === r.label ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {r.label}
          </button>
        ))}
      </div>
      <span ref={probe} aria-hidden="true" className="hidden" />
      <div
        ref={box}
        role="img"
        aria-label={`${symbol} daily candles${last ? `, last close ${last.close.toFixed(2)} on ${last.time}` : ""}`}
        className="h-[340px] w-full"
      />
    </div>
  );
}
