// The demo's made-up day of prices, for the 1D chart on Markets, whatever time
// the demo is started. Apart from day-line.test.ts, so the two run side by side.

import { afterEach, beforeEach, expect, it } from "vitest";
import { dayLine } from "@/lib/dashboard/day-line";
import { DEMO_SYMBOLS, seedDemo } from "@/lib/demo/seed";
import { etToUtc } from "@/lib/worker/schedule";
import { testDb } from "./helpers/db";

let demo: ReturnType<typeof testDb>;
beforeEach(() => { demo = testDb(); });
afterEach(() => demo.close());

it.each([
  ["on a Friday afternoon", "2026-12-04", 14 * 60 + 7, "2026-12-04", "2026-12-03", "13:52", 60],
  ["on a Monday morning", "2026-12-07", 10 * 60 + 7, "2026-12-07", "2026-12-04", "09:52", 50],
  ["before the open", "2026-12-04", 8 * 60 + 7, "2026-12-04", "2026-12-03", "07:52", 40],
  // From 7 PM in winter it's already tomorrow in UTC, and the made-up latest price is tomorrow's.
  ["in the last hour of the day", "2026-12-03", 19 * 60 + 37, "2026-12-03", "2026-12-03", "19:22", 90],
  ["at night", "2026-12-03", 22 * 60 + 7, "2026-12-03", "2026-12-02", "19:45", 90],
  ["on a Sunday", "2026-12-06", 12 * 60 + 7, "2026-12-04", "2026-12-03", "19:45", 90],
])("the demo has a day of moving prices for every stock %s", { timeout: 60_000 }, async (_, date, minutes, day, before, lastSeeded, atLeast) => {
  const now = etToUtc(date, minutes);
  await seedDemo(demo.db, now);
  const closeOf = async (symbol: string, d: string) => (await demo.db.bar.findFirstOrThrow({ where: { symbol, interval: "day", ts: new Date(d) } })).close;
  for (const { symbol } of DEMO_SYMBOLS) {
    const line = (await dayLine(demo.db, symbol, now))!;
    const values = line.points.map((p) => p.value);
    expect(line.day).toBe(day);
    expect(values.length).toBeGreaterThanOrEqual(atLeast);
    expect(new Set(values).size).toBeGreaterThan(10);
    expect(line.previousClose).toBeCloseTo(await closeOf(symbol, before), 2);
    // Every 15 minutes, up to the latest price or the end of the day.
    const stamps = line.points.map((p) => new Date(Number(p.time) * 1000));
    expect(stamps.map((t) => t.toISOString().slice(11, 16))).toContain(lastSeeded);
    if (day !== date || minutes >= 20 * 60) expect(stamps.at(-1)!.toISOString().slice(11, 16)).toBe(lastSeeded);
    // Nothing trades from Friday evening to Monday. The sample pick saves one price of its own, a day before now.
    const between = stamps.filter((t) => t.toISOString().slice(0, 10) > before && t.toISOString().slice(0, 10) < day);
    expect(between.length).toBeLessThanOrEqual(symbol === "AURORA" ? 1 : 0);
    // It starts near the close before, ends near the day's own, and never jumps.
    const range = Math.max(...values) - Math.min(...values);
    const steps = values.slice(1).map((v, i) => Math.abs(v - values[i]));
    expect(Math.max(...steps)).toBeLessThan(Math.max(range * 0.4, values[0] * 0.005));
    expect(Math.abs(values[0] - line.previousClose!)).toBeLessThan(line.previousClose! * 0.005);
    if (day !== date) expect(Math.abs(values.at(-1)! - (await closeOf(symbol, day)))).toBeLessThan(range * 0.2);
  }
});
