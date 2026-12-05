import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { currentScreenRun, runScreen, screenTick } from "@/lib/screen/run";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
const now = new Date("2026-12-05T18:00:00Z");
beforeEach(async () => {
  await db.screenRun.deleteMany();
  await db.bar.deleteMany();
  await db.symbol.deleteMany();
  await db.ingestRun.deleteMany();
});
async function setup() {
  await db.symbol.createMany({ data: [{ symbol: "FICTA" }, { symbol: "FICTB" }] });
  await db.bar.createMany({ data: Array.from({ length: 100 }, (_, i) => {
    const close = 50 + i * 0.03 + (i % 2 ? 0.5 : -0.5);
    return { symbol: "FICTA", interval: "day", ts: new Date(Date.UTC(2026, 8, i + 1)),
      open: close, high: close + 1, low: close - 1, close, volume: 100, fetchedAt: now };
  }) });
}

describe("screen run storage and replay", () => {
  it("records every watched symbol, missing history, both periods, and a frozen config", async () => {
    await setup();
    const run = await runScreen(db, { asOf: now });
    const rows = await db.screenResult.findMany({ where: { screenRunId: run.id }, orderBy: { symbol: "asc" }, include: { backtests: true } });
    expect(rows).toHaveLength(2);
    expect(rows[0].barAt! < new Date("2026-12-05")).toBe(true);
    expect(rows[0].backtests.map(b => b.period).sort()).toEqual(["holdout", "in-sample"]);
    expect(rows[1].failedRule).toBe("insufficient-history-or-volatility");
    expect(rows[1].eligible).toBe(false);
    expect(run.config).toMatchObject({ costBps: 20, cutoff: "2026-01-01T00:00:00.000Z" });
  });
  it("deduplicates identical runs; revised bars create a new immutable snapshot", async () => {
    await setup();
    const first = await runScreen(db, { asOf: now });
    expect((await runScreen(db, { asOf: now })).id).toBe(first.id);
    await db.bar.updateMany({ where: { symbol: "FICTA", ts: new Date("2026-12-04") }, data: { volume: 1 } });
    expect((await runScreen(db, { asOf: now })).id).not.toBe(first.id);
    expect(await db.screenRun.count()).toBe(2);
  });
  it("excludes current and future bar dates, independently of fetch time", async () => {
    await setup();
    const run = await runScreen(db, { asOf: now });
    await db.bar.updateMany({ where: { ts: { gte: new Date("2026-12-05") } }, data: { volume: 123 } });
    expect((await runScreen(db, { asOf: now })).cacheKey).toBe(run.cacheKey);
  });
  it("replays twice identically and never replaces the default live run", async () => {
    await setup();
    const live = await runScreen(db, { asOf: now });
    const replay = await runScreen(db, { asOf: new Date("2026-11-01T12:00:00Z"), kind: "replay" });
    expect(replay.id).not.toBe(live.id);
    expect((await runScreen(db, { asOf: new Date("2026-11-01T12:00:00Z"), kind: "replay" })).id).toBe(replay.id);
    expect((await db.screenRun.findFirst({ where: { kind: "live" }, orderBy: { id: "desc" } }))!.id).toBe(live.id);
    const newestBar = await db.screenResult.findFirst({ where: { screenRunId: replay.id, symbol: "FICTA" } });
    expect(newestBar!.barAt! < new Date("2026-11-01")).toBe(true);
  });
  it("marks stale data blocked, and blocks only the symbol with invalid OHLC", async () => {
    await setup();
    await db.bar.deleteMany({ where: { ts: { gte: new Date("2026-11-01") } } });
    const run = await runScreen(db, { asOf: now });
    expect((await db.screenResult.findFirst({ where: { screenRunId: run.id, symbol: "FICTA" } }))!.failedRule).toBe("stale-bars");
    await db.bar.updateMany({ where: { symbol: "FICTA" }, data: { high: 1 } });
    const bad = await runScreen(db, { asOf: now });
    const rows = await db.screenResult.findMany({ where: { screenRunId: bad.id }, orderBy: { symbol: "asc" }, include: { backtests: true } });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ symbol: "FICTA", failedRule: "invalid-bars", passed: false, eligible: false });
    expect(rows[0].backtests).toHaveLength(0);
    expect(rows[1].failedRule).toBe("insufficient-history-or-volatility");
  });
  it("worker runs daily and after watchlist or ingest changes, with no endless duplicate runs", async () => {
    await setup();
    expect(await screenTick(db, now)).toBeNull();
    const ingest = () => db.ingestRun.create({ data: { kind: "bars", provider: "test", startedAt: now, status: "ok" } });
    await ingest();
    expect(await screenTick(db, now)).not.toBeNull();
    expect(await screenTick(db, now)).toBeNull();
    await ingest(); // same bars, new successful refresh
    expect(await screenTick(db, now)).not.toBeNull();
    expect(await screenTick(db, now)).toBeNull();
    await db.symbol.create({ data: { symbol: "FICTC" } });
    expect(await screenTick(db, now)).not.toBeNull();
    expect(await screenTick(db, new Date("2026-12-06T18:00:00Z"))).not.toBeNull();
  });
});

describe("active live snapshots", () => {
  it("restores a cached watchlist without retaining removed symbols or repeating worker runs", async () => {
    await setup();
    await db.ingestRun.create({ data: { kind: "bars", provider: "test", startedAt: now, status: "ok" } });
    const first = await runScreen(db, { asOf: now });
    await db.symbol.create({ data: { symbol: "FICTC" } });
    const added = await runScreen(db, { asOf: now });
    await db.symbol.update({ where: { symbol: "FICTC" }, data: { onWatchlist: false } });
    const restored = await runScreen(db, { asOf: now });
    expect(restored.id).toBe(first.id);
    expect(added.id).not.toBe(first.id);
    expect(await db.screenRun.count()).toBe(2);
    expect((await currentScreenRun(db))!.id).toBe(first.id);
    const rows = await db.screenResult.findMany({ where: { screenRunId: (await currentScreenRun(db))!.id } });
    expect(rows.map(r => r.symbol).sort()).toEqual(["FICTA", "FICTB"]);
    expect((await db.screenRun.findUnique({ where: { id: first.id } }))!.ts).toEqual(first.ts);
    expect(await screenTick(db, now)).toBeNull();
    expect(await screenTick(db, now)).toBeNull();
  });
  it("reactivates original data after a bar revision is reverted", async () => {
    await setup();
    const first = await runScreen(db, { asOf: now });
    const where = { symbol: "FICTA", ts: new Date("2026-12-04") };
    await db.bar.updateMany({ where, data: { volume: 1 } });
    await runScreen(db, { asOf: now });
    await db.bar.updateMany({ where, data: { volume: 100 } });
    expect((await runScreen(db, { asOf: now })).id).toBe(first.id);
    expect((await currentScreenRun(db))!.id).toBe(first.id);
    expect(await db.screenRun.count()).toBe(2);
  });
  it("neither new nor cached replay replaces the active live snapshot", async () => {
    await setup();
    const asOf = new Date("2026-11-01T12:00:00Z");
    await runScreen(db, { asOf, kind: "replay" });
    expect(await currentScreenRun(db)).toBeNull();
    const live = await runScreen(db, { asOf: now });
    await runScreen(db, { asOf, kind: "replay" });
    expect((await currentScreenRun(db))!.id).toBe(live.id);
  });
  it("falls back to existing live history before any active pointer has been set", async () => {
    await setup();
    const run = await runScreen(db, { asOf: now });
    await db.screenState.deleteMany();
    expect((await currentScreenRun(db))!.id).toBe(run.id);
  });
});

it("activates every newly computed live run after a cached run was selected", async () => {
  await setup();
  const first = await runScreen(db, { asOf: now });
  expect((await db.screenState.findUnique({ where: { kind: "live" } }))!.runId).toBe(first.id);
  await runScreen(db, { asOf: now });
  await db.symbol.create({ data: { symbol: "FICTC" } });
  const newer = await runScreen(db, { asOf: now });
  expect(newer.id).not.toBe(first.id);
  expect((await currentScreenRun(db))!.id).toBe(newer.id);
});
