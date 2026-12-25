// The 1D chart's switch, texts and demo data, the new table's migration, and
// who may read it. Everything here is made up.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SymbolChart } from "@/app/markets/SymbolChart";
import { addCandles } from "@/components/charts/candles";
import { DayChart, type DayKind, DayText } from "@/components/charts/DayChart";
import { keepInView, WEEK_CLOCK } from "@/components/charts/market-clock";
import { WeekChart, WeekText } from "@/components/charts/WeekChart";
import type { ThemeColors } from "@/components/charts/theme";
import { dayCandles, weekCandles } from "@/lib/dashboard/day-candles";
import { dayLine } from "@/lib/dashboard/day-line";
import type { DayLine, DaySlot, WeekCandles } from "@/lib/dashboard/spans";
import { DEMO_SYMBOLS, seedDemo } from "@/lib/demo/seed";
import { etToUtc } from "@/lib/worker/schedule";
import { testDb } from "./helpers/db";

const line = (over: Partial<DayLine> = {}): DayLine => ({
  day: "2026-12-23", points: [{ time: 1, value: 100 }, { time: 2, value: 103 }], previousClose: 99, change: { amount: 4, fraction: 4 / 99 }, ...over,
});
const slots: DaySlot[] = [{ time: 0, open: 100, high: 102, low: 99, close: 101, volume: 5 }, { time: 900 }, { time: 1800, open: 101, high: 103, low: 100, close: 102.5, volume: 7 }, { time: 2700 }];

describe("the 1D chart", () => {
  const html = (day: DayLine, s: DaySlot[], kind: DayKind) => renderToStaticMarkup(createElement(DayChart, { symbol: "TESTA", day, slots: s, kind }));

  it("shows candles, says how current they are, and names the previous close", () => {
    const out = html(line(), slots, "Candles");
    expect(out).toContain('aria-label="TESTA 15-minute candles on Wed, Dec 23, from $100.00 to $102.50"');
    expect(out).toContain("up to about 30 minutes behind");
    expect(out).toContain("previous close, $99.00");
    expect(out).not.toContain("TESTA price on");
  });

  it("shows the line when you pick it", () => {
    const out = html(line(), slots, "Line");
    expect(out).toContain('aria-label="TESTA price on Wed, Dec 23, from $100.00 to $103.00"');
    expect(out).not.toContain("15-minute candles");
    expect(out).toContain("previous close, $99.00");
  });

  it("shows the line, and says why, when there are no candles", () => {
    const out = html(line(), [], "Candles");
    expect(out).toContain("TESTA price on");
    expect(out).toContain("No 15-minute candles saved for this day.");
  });

  it("leaves out a previous close it doesn't have", () => {
    for (const kind of ["Candles", "Line"] as const) expect(html(line({ previousClose: null, change: null }), slots, kind)).not.toContain("previous close");
  });

  it("copes with candles but no line, and with neither", () => {
    const bare = line({ points: [{ time: 1, value: 100 }] });
    expect(html(bare, slots, "Candles")).toContain("15-minute candles on");
    expect(html(bare, slots, "Line")).toContain("Not enough prices saved");
    expect(html(bare, [], "Candles")).toBe("");
  });

  it("keeps the day's change above it", () => {
    const text = (day: DayLine | null, s: DaySlot[]) => renderToStaticMarkup(createElement(DayText, { day, slots: s }));
    expect(text(line(), slots)).toContain("+$4.00 · +4.04%");
    expect(text(line({ points: [] }), slots)).toContain("+$4.00");
    expect(text(line({ points: [] }), [])).toContain("Not enough prices saved");
    expect(text(null, [])).toContain("Not enough prices saved");
    expect(text(line({ change: null }), slots)).toContain("Wed, Dec 23");
  });

  it("the page still opens on daily candles, with 1D one click away", () => {
    const out = renderToStaticMarkup(createElement(SymbolChart, { symbol: "TESTA", day: line(), daySlots: slots, week: null, daily: [], weekly: [], weekUnfinished: false }));
    expect(out).toMatch(/aria-pressed="true"[^>]*>Daily</);
    expect(out).toMatch(/aria-pressed="false"[^>]*>1D</);
    expect([...out.matchAll(/>(1D|1W|1M|3M|6M|1Y|All)</g)].map((m) => m[1])).toEqual(["1D", "1W", "1M", "3M", "6M", "1Y", "All"]);
    expect(out).not.toContain(">Line<");
  });
});

describe("the 1W chart", () => {
  const week = (over: Partial<WeekCandles> = {}): WeekCandles => ({
    days: ["2026-12-18", "2026-12-21", "2026-12-22"], slots, previousClose: { day: "2026-12-17", value: 98 }, change: { amount: 4.5, fraction: 4.5 / 98 }, ...over,
  });
  const chart = (w: WeekCandles) => renderToStaticMarkup(createElement(WeekChart, { symbol: "TESTA", week: w }));
  const text = (w: WeekCandles | null) => renderToStaticMarkup(createElement(WeekText, { week: w }));

  it("says which days it shows, and where the change is measured from", () => {
    expect(chart(week())).toContain('aria-label="TESTA 15-minute candles from Fri, Dec 18 to Tue, Dec 22, last close $102.50"');
    expect(chart(week())).toContain("market hours, from Fri, Dec 18 to Tue, Dec 22.");
    expect(chart(week())).toContain("The dashed line is the close on Thu, Dec 17, $98.00.");
    expect(text(week())).toContain("+$4.50 · +4.59%");
    expect(text(week())).toContain("since the close on Thu, Dec 17");
  });

  it("copes with no earlier close, a single day, and nothing saved yet", () => {
    const alone = week({ days: ["2026-12-22"], previousClose: null });
    expect(chart(alone)).toContain("market hours, on Tue, Dec 22.");
    expect(chart(alone)).not.toContain("dashed line");
    expect(text(alone)).toContain("since the open on Tue, Dec 22");
    expect(text(null)).toContain("No 15-minute candles saved for the past week yet.");
  });

  it("names each day on the axis and leaves out the hours", () => {
    const mark = WEEK_CLOCK.timeScale!.tickMarkFormatter! as (time: unknown, type: number, locale: string) => string | null;
    const monday = Date.parse("2026-12-21T09:30:00Z") / 1000;
    expect([mark(monday, 2, "en"), mark(monday, 3, "en"), mark("2026-12-21", 2, "en")]).toEqual(["Mon 21", "", null]);
  });
});

describe("drawing candles", () => {
  it("leaves gaps empty in both the candles and the volume, and colors each by its direction", () => {
    const drawn: unknown[][] = [];
    const series = () => ({ setData: (d: unknown[]) => void drawn.push(d), applyOptions: () => {}, priceScale: () => ({ applyOptions: () => {} }) });
    const api = { addSeries: series, priceScale: () => ({ applyOptions: () => {} }) };
    const falling: DaySlot = { time: 3600, open: 102, high: 103, low: 100, close: 101, volume: 9 };
    const { paint } = addCandles(api as never, [...slots.slice(0, 2), falling] as never);
    paint({ gainSoft: "up", lossSoft: "down" } as ThemeColors);
    expect(drawn[0]).toEqual([{ time: 0, open: 100, high: 102, low: 99, close: 101 }, { time: 900 }, { time: 3600, open: 102, high: 103, low: 100, close: 101 }]);
    expect(drawn[1]).toEqual([{ time: 0, value: 5, color: "up" }, { time: 900 }, { time: 3600, value: 9, color: "down" }]);
  });

  it("the previous close stays in view, whichever side of the prices it's on", () => {
    const range = (minValue: number, maxValue: number) => () => ({ priceRange: { minValue, maxValue } });
    expect(keepInView(99)(range(100, 103))!.priceRange).toEqual({ minValue: 99, maxValue: 103 });
    expect(keepInView(110)(range(100, 103))!.priceRange).toEqual({ minValue: 100, maxValue: 110 });
    expect(keepInView(101)(range(100, 103))!.priceRange).toEqual({ minValue: 100, maxValue: 103 });
    expect(keepInView(101)(() => null)).toBeNull();
  });
});

describe("the demo", () => {
  const demo = testDb();
  afterAll(demo.close);
  it("has made-up candles that follow its line, for the finished part of the day", { timeout: 60_000 }, async () => {
    const now = etToUtc("2026-12-04", 14 * 60 + 7);
    await seedDemo(demo.db, now);
    for (const { symbol } of DEMO_SYMBOLS) {
      const day = (await dayLine(demo.db, symbol, now))!;
      const all = await dayCandles(demo.db, symbol, day.day, now);
      const drawn = all.flatMap((s) => ("open" in s ? [s] : []));
      expect([all.length, drawn.length]).toEqual([26, 18]); // 9:30 to 2 PM
      const values = day.points.map((p) => p.value);
      const room = (Math.max(...values) - Math.min(...values)) * 0.1 + values[0] * 0.003;
      for (const [i, c] of drawn.entries()) {
        expect(c.low).toBeGreaterThan(Math.min(...values) - room);
        expect(c.high).toBeLessThan(Math.max(...values) + room);
        if (i > 0) expect(c.open).toBe(drawn[i - 1].close);
      }
      expect(new Set(drawn.map((c) => c.close)).size).toBeGreaterThan(5);
    }
    // And the four days before it, inside each day's made-up range.
    for (const { symbol } of DEMO_SYMBOLS) {
      const w = (await weekCandles(demo.db, symbol, now))!;
      expect(w.days).toEqual(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
      expect(w.slots.filter((s) => "open" in s)).toHaveLength(4 * 26 + 18);
      expect(w.previousClose?.day).toBe("2026-11-27");
      for (const [i, day] of w.days.slice(0, 4).entries()) {
        const bar = (await demo.db.bar.findFirst({ where: { symbol, interval: "day", ts: new Date(day) } }))!;
        const mine = w.slots.slice(i * 26, i * 26 + 26).flatMap((s) => ("open" in s ? [s] : []));
        expect([mine[0].open, mine[25].close]).toEqual([bar.open, bar.close]);
        expect(Math.max(...mine.map((c) => c.high))).toBeLessThan(bar.high * 1.003);
        expect(Math.min(...mine.map((c) => c.low))).toBeGreaterThan(bar.low * 0.997);
      }
    }
    expect(await demo.db.ingestRun.findMany({ where: { kind: "candles" } })).toMatchObject([{ status: "ok", provider: "demo", written: (4 * 26 + 18) * DEMO_SYMBOLS.length }]);
  });
});

describe("the intraday_candles migration", () => {
  it("adds one table and changes no row", () => {
    const root = "prisma/migrations";
    const all = readdirSync(root).filter((f) => /^\d/.test(f)).sort();
    const mine = all.findIndex((f) => f.endsWith("_intraday_candles"));
    expect(mine).toBeGreaterThan(0);
    const db = new DatabaseSync(":memory:");
    const apply = (names: string[]) => names.forEach((n) => db.exec(readFileSync(path.join(root, n, "migration.sql"), "utf8")));
    apply(all.slice(0, mine));
    db.exec(`INSERT INTO "Symbol" (symbol) VALUES ('TESTA')`);
    db.exec(`INSERT INTO "Bar" VALUES ('TESTA', 'day', '2026-12-01', 1, 2, 0.5, 1.5, 100, '2026-12-01')`);
    db.exec(`INSERT INTO "Quote" (symbol, ts, last, fetchedAt) VALUES ('TESTA', '2026-12-01', 1.5, '2026-12-01')`);
    db.exec(`INSERT INTO "IngestRun" (kind, provider, startedAt, status) VALUES ('quotes', 'robinhood', '2026-12-01', 'ok')`);
    const tables = () => db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`).all();
    const rows = () => ["Symbol", "Bar", "Quote", "IngestRun"].map((t) => db.prepare(`SELECT * FROM "${t}"`).all());
    const before = [tables(), rows()];
    apply(all.slice(mine, mine + 1));
    expect(tables().filter((t) => t.name !== "IntradayBar")).toEqual(before[0]);
    expect(rows()).toEqual(before[1]);
    expect(db.prepare(`SELECT * FROM "IntradayBar"`).all()).toEqual([]);
    db.close();
  });
});

describe("who may read the 15-minute candles", () => {
  // Nothing that screens, scores, approves, orders or prompts the agent: 15 minutes must never pass for a day.
  const ALLOWED = ["src/app/markets/page.tsx", "src/lib/dashboard/day-candles.ts", "src/lib/demo/seed.ts", "src/lib/ingest/candles.ts", "src/lib/splits/store.ts", "src/lib/worker/tick.ts"];
  it("only the fetch that saves them, the two charts, a split that clears them, and the demo", () => {
    const files = ["src", "worker", "scripts", "agent"].flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => path.posix.join(root, f.replaceAll("\\", "/"))))
      .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !f.startsWith("src/generated/"));
    expect(files.length).toBeGreaterThan(100);
    const touching = files.filter((f) => /intradayBar|IntradayBar|day-candles|ingest\/candles|intradayBars/.test(readFileSync(f, "utf8")));
    expect(touching.sort()).toEqual(ALLOWED);
  });

  it("the split code only ever deletes them", () => {
    const uses = [...readFileSync("src/lib/splits/store.ts", "utf8").matchAll(/intradayBar\.(\w+)/g)].map((m) => m[1]);
    expect(uses).toEqual(["deleteMany"]);
  });

  it("the daily table still takes only daily candles", () => {
    for (const f of ALLOWED) if (f !== "src/lib/splits/store.ts") expect(readFileSync(f, "utf8"), f).not.toMatch(/\.bar\.(create|upsert|update)/); // that one rescales them
  });
});
