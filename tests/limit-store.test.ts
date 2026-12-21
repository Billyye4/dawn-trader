// Storing risk-limit changes: loading the limits in force, applying a plan,
// and cancelling a pending change. Values are made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { planEdit } from "@/lib/checklist/limit-edits";
import { applyPlan, cancelPending, loadLimitChanges, loadLimits } from "@/lib/checklist/limit-store";
import { DEFAULT_LIMITS } from "@/lib/checklist/limits";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2027-01-05T17:30:00Z"); // Tue 12:30 PM ET
const OPEN = new Date("2027-01-06T14:30:00Z"); // Wed 9:30 AM ET

beforeEach(async () => {
  await db.riskLimitChange.deleteMany();
});

async function save(values: Parameters<typeof planEdit>[1], now = NOW) {
  const plan = planEdit(await loadLimitChanges(db), values, now);
  if (!plan.ok) throw new Error(plan.problems.join(" "));
  await applyPlan(db, plan, now);
  return plan;
}

describe("limit store", () => {
  it("loads the defaults with nothing stored", async () => {
    expect(await loadLimits(db, NOW)).toEqual({ ok: true, limits: DEFAULT_LIMITS });
  });

  it("applies a lowering at once and keeps the request time", async () => {
    await save({ maxOrderCents: 5_000 });
    expect(await loadLimits(db, NOW)).toMatchObject({ ok: true, limits: { maxOrderCents: 5_000 } });
    expect(await loadLimitChanges(db)).toEqual([
      expect.objectContaining({ key: "maxOrderCents", oldValue: 10_000, newValue: 5_000, riskier: false, requestedAt: NOW, effectiveAt: NOW, cancelledAt: null }),
    ]);
  });

  it("holds a raise until the open", async () => {
    await save({ maxOrderCents: 15_000 });
    expect(await loadLimits(db, new Date(OPEN.getTime() - 1))).toMatchObject({ limits: { maxOrderCents: 10_000 } });
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 15_000 } });
  });

  it("cancels the pending change a new value replaces, in the same save", async () => {
    await save({ maxOrderCents: 15_000 });
    await save({ maxOrderCents: 8_000 });
    const rows = await loadLimitChanges(db);
    expect(rows.map((r) => [r.newValue, r.cancelledAt])).toEqual([[15_000, NOW], [8_000, null]]);
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 8_000 } });
  });

  it("cancels a pending change once, and never one in effect", async () => {
    await save({ maxOrderCents: 15_000, collarBps: 50 });
    const [raise, lower] = await loadLimitChanges(db);
    expect(raise.key).toBe("maxOrderCents");
    expect(await cancelPending(db, lower.id, NOW)).toBe(false);
    expect(await cancelPending(db, raise.id, NOW)).toBe(true);
    expect(await cancelPending(db, raise.id, NOW)).toBe(false);
    expect(await cancelPending(db, 9_999, NOW)).toBe(false);
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 10_000, collarBps: 50 } });
  });

  it("can't cancel a raise after it took effect", async () => {
    await save({ maxOrderCents: 15_000 });
    const [raise] = await loadLimitChanges(db);
    expect(await cancelPending(db, raise.id, OPEN)).toBe(false);
  });

  it("fails closed on a stored value the rules don't allow", async () => {
    await db.riskLimitChange.create({ data: { key: "maxDayTrades", oldValue: 2, newValue: 9, riskier: true, requestedAt: NOW, effectiveAt: NOW } });
    expect(await loadLimits(db, NOW)).toMatchObject({ ok: false, problems: [expect.stringContaining("maxDayTrades")] });
  });
});
