import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { budgetUsage } from "@/lib/agent/budget";
import { ingestDailyBars } from "@/lib/ingest/ingest";
import { CUT_OFF_AFTER_MS, settleIngest } from "@/lib/ingest/settle";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { CHUNK } from "@/lib/research/fetch";
import { UNIVERSE_V2 } from "@/lib/research/universe";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
beforeEach(async () => { await db.ingestRun.deleteMany(); });

const started = new Date("2026-12-07T14:00:00Z");
const later = (ms: number) => new Date(started.getTime() + ms);
const add = (data: { status?: string; costUsd?: number | null; provider?: string; kind?: string } = {}) =>
  db.ingestRun.create({ data: { kind: "research-bars", provider: "robinhood", status: "running", startedAt: started, ...data } });
const read = (id: number) => db.ingestRun.findUniqueOrThrow({ where: { id } });

describe("settling a price run's unknown cost", () => {
  it("closes a cut-off run as failed, and the agent's budget is known again", async () => {
    const { id } = await add();
    const now = later(CUT_OFF_AFTER_MS);
    expect((await budgetUsage(db, now)).unknownIngest).toBe(true);
    expect(await settleIngest(db, id, 0.01, now)).toMatch(/cut off: closed as failed/);
    expect(await read(id)).toMatchObject({ status: "failed", costUsd: 0.01, finishedAt: now, written: 0 });
    expect((await read(id)).detail).toMatch(/entered by hand/);
    expect(await budgetUsage(db, now)).toMatchObject({ unknownIngest: false, ingestUsd: 0.01 });
  });

  it("leaves a run alone while it could still be going, and says how long to wait", async () => {
    const { id } = await add();
    await expect(settleIngest(db, id, 0.01, later(CUT_OFF_AFTER_MS - 1))).rejects.toThrow(/may still be going.* in 1 minute\./);
    await expect(settleIngest(db, id, 0.01, later(60_000))).rejects.toThrow(/in 44 minutes\./);
    expect(await read(id)).toMatchObject({ status: "running", costUsd: null, finishedAt: null });
  });

  it("waits longer than the longest fetch can take: every research symbol and SPY, 2 minutes a run", () => {
    expect(CUT_OFF_AFTER_MS).toBeGreaterThan(Math.ceil((UNIVERSE_V2.length + 1) / CHUNK) * 2 * 60_000);
  });

  it.each(["failed", "ok", "partial"])("only adds the cost to a finished run (%s), at any age", async (status) => {
    const { id } = await add({ status });
    const before = await read(id);
    expect(await settleIngest(db, id, 0.02, started)).toMatch(/settled for #/);
    expect(await read(id)).toEqual({ ...before, costUsd: 0.02 });
  });

  it("never replaces a known cost, even zero, and refuses other providers and unknown ids", async () => {
    const now = later(CUT_OFF_AFTER_MS);
    for (const bad of [{ costUsd: 0.005, status: "ok" }, { costUsd: 0, status: "failed" }, { provider: "fixture" }]) {
      const { id } = await add(bad);
      const before = await read(id);
      await expect(settleIngest(db, id, 1, now)).rejects.toThrow(/Only Robinhood runs with an unknown cost/);
      expect(await read(id)).toEqual(before);
    }
    await expect(settleIngest(db, 999_999, 1, now)).rejects.toThrow(/no price run #999999/);
  });

  it.each([[0, 1], [-1, 1], [1.5, 1], [NaN, 1], [1, -0.01], [1, NaN], [1, Infinity]])("refuses id %s with cost %s", async (id, usd) => {
    await expect(settleIngest(db, id, usd)).rejects.toThrow(/Invalid run id or cost/);
  });

  it("changes only the run it was given", async () => {
    const { id } = await add();
    const other = await add();
    await settleIngest(db, id, 0.01, later(CUT_OFF_AFTER_MS));
    expect(await read(other.id)).toEqual(other);
  });

  it("keeps the real result when the run finishes just before the change is saved", async () => {
    const { id } = await add();
    const stale = await read(id);
    await db.ingestRun.update({ where: { id }, data: { status: "ok", costUsd: 0.004, written: 12, finishedAt: started } });
    const racing = { ingestRun: { findUnique: async () => stale, updateMany: db.ingestRun.updateMany.bind(db.ingestRun) } } as unknown as PrismaClient;
    await expect(settleIngest(racing, id, 0.01, later(CUT_OFF_AFTER_MS))).rejects.toThrow(/finished on its own/);
    expect(await read(id)).toMatchObject({ status: "ok", costUsd: 0.004, written: 12 });
  });

  it("a run that was live after all saves its own result and cost when it finishes", async () => {
    const provider = {
      name: "robinhood", drainCost: () => 0.004,
      getDailyBars: async () => {
        const run = await db.ingestRun.findFirstOrThrow({ where: { status: "running" } });
        await settleIngest(db, run.id, 0.01, later(CUT_OFF_AFTER_MS));
        return [{ symbol: "FICTA", interval: "day", ts: new Date("2026-12-04T00:00:00Z"), open: 10, high: 11, low: 9, close: 10, volume: 1 }];
      },
    } as unknown as MarketDataProvider;
    const r = await ingestDailyBars(db, { provider, now: started, symbols: ["FICTA"], range: { from: started, to: started }, kind: "research-bars" });
    expect(await read(r.runId)).toMatchObject({ status: "ok", costUsd: 0.004, detail: null });
  });
});
