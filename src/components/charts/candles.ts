import { CandlestickSeries, HistogramSeries, type IChartApi, type ISeriesApi, type Time } from "lightweight-charts";
import type { ThemeColors } from "./theme";

/** A candle, or only a time to leave its place empty. */
export type CandleRow<T extends Time = Time> = { time: T } | { time: T; open: number; high: number; low: number; close: number; volume: number };

/**
 * Draws candles with their volume beneath, in the shared green and red. Returns
 * the candle series, and what paints both in a theme's colors.
 */
export function addCandles(api: IChartApi, rows: readonly CandleRow[]): { series: ISeriesApi<"Candlestick">; paint: (colors: ThemeColors) => void } {
  const series = api.addSeries(CandlestickSeries, { borderVisible: false });
  const volume = api.addSeries(HistogramSeries, { priceScaleId: "volume", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  api.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
  series.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } });
  series.setData(rows.map((r) => ("open" in r ? { time: r.time, open: r.open, high: r.high, low: r.low, close: r.close } : { time: r.time })));
  return {
    series,
    paint: (k) => {
      series.applyOptions({ upColor: k.gain, downColor: k.loss, wickUpColor: k.gain, wickDownColor: k.loss, priceLineColor: k.sun });
      volume.setData(rows.map((r) => ("open" in r ? { time: r.time, value: r.volume, color: r.close >= r.open ? k.gainSoft : k.lossSoft } : { time: r.time })));
    },
  };
}
