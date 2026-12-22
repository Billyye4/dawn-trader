import { afterAll, beforeEach, expect, it } from "vitest";
import { testDb } from "./helpers/db";
import { scoreSuggestions } from "@/lib/agent/scoring";
const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await db.agentRun.deleteMany(); await db.bar.deleteMany(); await db.symbol.deleteMany(); });
it("scores exact benchmark sessions, waits for missing symbol data, and never uses a forming bar", async () => {
  const createdAt = new Date("2026-12-04T15:00:00Z");
  await db.symbol.createMany({ data: [{ symbol: "FICTA" }, { symbol: "SPY" }] });
  const run = await db.agentRun.create({ data: { startedAt: createdAt, status: "ok", promptVersion: "test", ownerPid: 0, seed: 1, costUsd: 0, benchmark: "SPY", benchmarkPrice: 100 } });
  const pick = await db.suggestion.create({ data: { agentRunId: run.id, source: "agent", pairIndex: 0, symbol: "FICTA",
    thesis: "Fixture", risks: ["Fixture"], createdAt, sessionDate: "2026-12-04", priceAtSuggestion: 100, priceObservedAt: createdAt, stop: 98, target: 103 } });
  const bar = (symbol: string, date: string, close: number) => ({ symbol, interval: "day", ts: new Date(date), open: close, high: close, low: close, close, volume: 100, fetchedAt: createdAt });
  await db.bar.createMany({ data: [bar("SPY", "2026-12-07", 101), bar("SPY", "2026-12-08", 102), bar("FICTA", "2026-12-08", 110)] });
  expect(await scoreSuggestions(db, new Date("2026-12-08T15:00:00Z"))).toBe(0);
  await db.bar.create({ data: bar("FICTA", "2026-12-07", 105) });
  expect(await scoreSuggestions(db, new Date("2026-12-08T15:00:00Z"))).toBe(1);
  const score = await db.suggestionScore.findUniqueOrThrow({ where: { suggestionId_horizonDays: { suggestionId: pick.id, horizonDays: 1 } } });
  expect(score.returnPct).toBeCloseTo(5);
  expect(score.benchmarkReturnPct).toBeCloseTo(1);
  expect(score.excessReturnPct).toBeCloseTo(4);
  expect(score.observedAt).toEqual(new Date("2026-12-07"));
  expect(await scoreSuggestions(db, new Date("2026-12-09T15:00:00Z"))).toBe(0);
});

it("computes 1/5/20-session horizons on the benchmark calendar", async () => {
  await db.agentRun.deleteMany(); await db.bar.deleteMany();
  await db.symbol.createMany({ data: [{ symbol: "FICTA" }, { symbol: "SPY" }] });
  const createdAt = new Date("2026-10-01T15:00:00Z");
  const run = await db.agentRun.create({ data: { startedAt: createdAt, status: "ok", promptVersion: "test",
    ownerPid: 0, seed: 1, costUsd: 0, benchmark: "SPY", benchmarkPrice: 100 } });
  await db.suggestion.create({ data: { agentRunId: run.id, source: "strongest_trend", pairIndex: 0, symbol: "FICTA",
    thesis: "Fixture", risks: ["Fixture"], createdAt, sessionDate: "2026-10-01", priceAtSuggestion: 100,
    priceObservedAt: createdAt, stop: 98, target: 103 } });
  const dates: Date[] = [];
  for (let t = Date.UTC(2026, 9, 2); dates.length < 20; t += 86400000) {
    const date = new Date(t); if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) dates.push(date);
  }
  await db.bar.createMany({ data: dates.flatMap((ts, i) => ["FICTA", "SPY"].map(symbol => {
    const close = 100 + (i + 1) * (symbol === "SPY" ? 1 : 2);
    return { symbol, interval: "day", ts, open: close, high: close, low: close, close, volume: 1, fetchedAt: ts };
  })) });
  expect(await scoreSuggestions(db, new Date("2026-11-15T15:00:00Z"))).toBe(3);
  const scores = await db.suggestionScore.findMany({ orderBy: { horizonDays: "asc" } });
  expect(scores.map(s => s.horizonDays)).toEqual([1, 5, 20]);
  expect(scores.map(s => Math.round(s.excessReturnPct))).toEqual([1, 5, 20]);
});
