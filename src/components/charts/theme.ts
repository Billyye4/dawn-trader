import { ColorType, createChart, type ChartOptions, type DeepPartial, type IChartApi } from "lightweight-charts";

// What the charts share: colors from the active Dawn theme, which follow it
// when the theme or light/dark mode changes.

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

export function themeColors(probe: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const c = (v: string) => resolveColor(probe, ctx, v);
  const sunSoft = c("color-mix(in oklab, var(--dawn-sun) 28%, transparent)");
  return {
    text: c("var(--dawn-muted)"),
    grid: c("color-mix(in oklab, var(--dawn-line) 45%, transparent)"),
    line: c("var(--dawn-line)"),
    gain: c("var(--dawn-gain)"),
    loss: c("var(--dawn-loss)"),
    gainSoft: c("color-mix(in oklab, var(--dawn-gain) 35%, transparent)"),
    lossSoft: c("color-mix(in oklab, var(--dawn-loss) 35%, transparent)"),
    sun: c("var(--dawn-sun)"),
    sunSoft,
    // The same color, fully clear. Fading to plain "transparent" would pass through grey.
    sunClear: sunSoft.replace(/[\d.]+\)$/, "0)"),
  };
}
export type ThemeColors = ReturnType<typeof themeColors>;

/** A chart in Dawn's style. `probe` is a hidden element inside the page, for reading colors. */
export function dawnChart(box: HTMLElement, probe: HTMLElement, options: DeepPartial<ChartOptions> = {}): IChartApi {
  const k = themeColors(probe);
  const api = createChart(box, {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: k.text,
      // The canvas needs real font names, not CSS variables.
      fontFamily: getComputedStyle(document.body).fontFamily,
      attributionLogo: false, // ChartCredit, under every chart, gives the credit instead
    },
    grid: { vertLines: { visible: false }, horzLines: { color: k.grid } },
    rightPriceScale: { borderVisible: false, entireTextOnly: true },
    timeScale: { borderVisible: false },
    crosshair: { horzLine: { labelBackgroundColor: k.line }, vertLine: { labelBackgroundColor: k.line } },
    handleScroll: true,
    handleScale: true,
  });
  api.applyOptions(options);
  return api;
}

/** Paints the chart now and whenever the theme or light/dark mode changes. Returns what stops it. */
export function followTheme(api: IChartApi, probe: HTMLElement, paintSeries: (colors: ThemeColors) => void): () => void {
  const paint = () => {
    const k = themeColors(probe);
    api.applyOptions({
      layout: { textColor: k.text },
      grid: { horzLines: { color: k.grid } },
      crosshair: { horzLine: { labelBackgroundColor: k.line }, vertLine: { labelBackgroundColor: k.line } },
    });
    paintSeries(k);
  };
  paint();
  const observer = new MutationObserver(paint);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-mode"] });
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", paint);
  return () => {
    observer.disconnect();
    media.removeEventListener("change", paint);
  };
}
