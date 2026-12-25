// TradingView's license asks for a link on every page that uses its charts, and
// its notice. Dawn turns the library's own logo off, so these must be there.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SymbolChart } from "@/app/markets/SymbolChart";
import { ChartCredit } from "@/components/charts/ChartCredit";
import { ClockLine } from "@/components/charts/ClockLine";
import { DayCandles } from "@/components/charts/DayCandles";

const LINK = 'href="https://www.tradingview.com/"';
const count = (html: string) => html.split(LINK).length - 1;

describe("the credit for the charts", () => {
  it("names TradingView, and opens its site in a new tab without saying where from", () => {
    const html = renderToStaticMarkup(createElement(ChartCredit));
    expect(html.replace(/<[^>]+>/g, "")).toBe("Charts by TradingView");
    expect(html).toContain(LINK);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("is under each kind of chart, once", () => {
    const line = createElement(ClockLine, { points: [{ time: 1, value: 1 }, { time: 2, value: 2 }], label: "A line", className: "" });
    const day = createElement(DayCandles, { slots: [{ time: 0, open: 1, high: 2, low: 1, close: 2, volume: 1 }], label: "Candles", className: "" });
    const page = createElement(SymbolChart, { symbol: "TESTA", day: null, daySlots: [], week: null, daily: [], weekly: [], weekUnfinished: false });
    for (const chart of [line, day, page]) expect(count(renderToStaticMarkup(chart))).toBe(1);
  });

  it("can't be forgotten: whatever draws a chart shows it, and only the shared style creates one", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).map((f) => path.posix.join("src", f.replaceAll("\\", "/"))).filter((f) => /\.tsx?$/.test(f) && !f.startsWith("src/generated/"));
    const using = (text: RegExp) => files.filter((f) => text.test(readFileSync(f, "utf8"))).sort();
    expect(using(/\bcreateChart\(/)).toEqual(["src/components/charts/theme.ts"]);
    const drawing = using(/= dawnChart\(/);
    expect(drawing).toEqual(["src/app/markets/SymbolChart.tsx", "src/components/charts/ClockLine.tsx", "src/components/charts/DayCandles.tsx"]);
    for (const f of drawing) expect(readFileSync(f, "utf8"), f).toContain("<ChartCredit />");
  });

  it("replaces the logo, and the README carries the notice", () => {
    expect(readFileSync("src/components/charts/theme.ts", "utf8")).toContain("attributionLogo: false");
    expect(readFileSync("README.md", "utf8")).toMatch(/TradingView Lightweight Charts™\n> Copyright \(c\) \d{4} TradingView, Inc\. https:\/\/www\.tradingview\.com\//);
  });
});
