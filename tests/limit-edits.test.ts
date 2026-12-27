// Editing the risk limits: the metadata, display units, which way is riskier,
// when a riskier change takes effect, and planning an edit. All values are
// made up.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  currentValues, effectiveOverrides, formatEt, formatLimit, fromDisplay, isLimitKey, isRiskier, LIMIT_GROUPS, LIMIT_KEYS, LIMIT_META,
  nextRegularOpen, pendingChanges, planCancel, planEdit, toDisplay, type LimitChangeRow, type LimitKey,
} from "@/lib/checklist/limit-edits";
import { DEFAULT_LIMITS, resolveLimits } from "@/lib/checklist/limits";

const TUE_NOON = new Date("2027-01-05T17:30:00Z"); // Tue Jan 5, 12:30 PM ET
const WED_OPEN = new Date("2027-01-06T14:30:00Z"); // Wed Jan 6, 9:30 AM ET

let nextId = 1;
const row = (o: Partial<LimitChangeRow> & Pick<LimitChangeRow, "key" | "newValue">): LimitChangeRow => ({
  id: nextId++, oldValue: 0, riskier: false, requestedAt: TUE_NOON, effectiveAt: TUE_NOON, cancelledAt: null, ...o,
});

/** Runs a plan the way the store does: cancel the replaced rows, append the new ones. */
function apply(rows: LimitChangeRow[], plan: ReturnType<typeof planEdit>, now: Date): LimitChangeRow[] {
  if (!plan.ok) throw new Error(plan.problems.join(" "));
  const kept = rows.map((r) => (plan.cancel.includes(r.id) && !r.cancelledAt && r.effectiveAt > now ? { ...r, cancelledAt: now } : r));
  return [...kept, ...plan.changes.map((c) => ({ ...c, id: nextId++, requestedAt: now, cancelledAt: null }))];
}

describe("limit metadata", () => {
  it("covers exactly the limits the checklist enforces", () => {
    expect([...LIMIT_KEYS].sort()).toEqual(Object.keys(DEFAULT_LIMITS).sort());
  });

  it("puts every limit in a known group, with a label and an explanation", () => {
    for (const key of LIMIT_KEYS) {
      expect(LIMIT_GROUPS).toContain(LIMIT_META[key].group);
      expect(LIMIT_META[key].label.length).toBeGreaterThan(3);
      expect(LIMIT_META[key].help).toMatch(/\.$/);
    }
    for (const group of LIMIT_GROUPS) expect(LIMIT_KEYS.some((k) => LIMIT_META[k].group === group)).toBe(true);
  });

  it.each(LIMIT_KEYS)("%s: its range matches the checklist's own validation", (key) => {
    const { min, max, unit } = LIMIT_META[key];
    const step = unit === "ratio" ? 0.01 : 1;
    const fieldProblem = (value: number) => {
      const r = resolveLimits({ [key]: value });
      return !r.ok && r.problems.some((p) => p.startsWith(`${key}:`));
    };
    expect(fieldProblem(min)).toBe(false);
    expect(fieldProblem(max)).toBe(false);
    expect(fieldProblem(min - step)).toBe(true);
    expect(fieldProblem(max + step)).toBe(true);
    expect(DEFAULT_LIMITS[key]).toBeGreaterThanOrEqual(min);
    expect(DEFAULT_LIMITS[key]).toBeLessThanOrEqual(max);
  });

  it("knows its own keys only", () => {
    expect(isLimitKey("maxOrderCents")).toBe(true);
    expect(isLimitKey("toString")).toBe(false);
    expect(isLimitKey("maxOrders")).toBe(false);
  });
});

describe("display units", () => {
  it.each<[LimitKey, number, string, string]>([
    ["maxOrderCents", 10_000, "100", "$100"],
    ["maxOrderCents", 12_345, "123.45", "$123.45"],
    ["maxOrderCents", 12_350, "123.5", "$123.5"],
    ["riskPerTradeBps", 100, "1", "1%"],
    ["riskPerTradeBps", 5, "0.05", "0.05%"],
    ["maxSpreadBpsExtended", 25, "0.25", "0.25%"],
    ["sameDayStopPct", 200, "2", "2×"],
    ["sameDayStopPct", 150, "1.5", "1.5×"],
    ["minRewardToRisk", 1.25, "1.25", "1.25 to 1"],
    ["minRewardToRisk", 2, "2", "2 to 1"],
    ["maxSymbolsHeld", 3, "3", "3"],
    ["earningsBlackoutDays", 7, "7", "7 days"],
    ["earningsBlackoutDays", 1, "1", "1 day"],
    ["maxQuoteAgeSeconds", 15, "15", "15 seconds"],
    ["maxQuoteAgeSeconds", 1, "1", "1 second"],
  ])("%s %d shows as %s (%s) and reads back exactly", (key, stored, shown, text) => {
    expect(toDisplay(key, stored)).toBe(shown);
    expect(formatLimit(key, stored)).toBe(text);
    expect(fromDisplay(key, shown)).toBe(stored);
  });

  it("accepts surrounding spaces and a trailing zero", () => {
    expect(fromDisplay("maxOrderCents", " 50 ")).toBe(5_000);
    expect(fromDisplay("maxOrderCents", "50.10")).toBe(5_010);
    expect(fromDisplay("riskPerTradeBps", "1.0")).toBe(100);
  });

  it.each<[LimitKey, string]>([
    ["maxOrderCents", ""],
    ["maxOrderCents", "abc"],
    ["maxOrderCents", "-5"],
    ["maxOrderCents", "1.234"],
    ["maxOrderCents", "1e3"],
    ["maxOrderCents", "$100"],
    ["maxOrderCents", "1,000"],
    ["maxOrderCents", ".5"],
    ["maxOrderCents", "1."],
    ["maxOrderCents", "Infinity"],
    ["maxOrderCents", "1234567890"],
    ["minRewardToRisk", "1.255"],
    ["maxSymbolsHeld", "1.5"],
    ["maxSymbolsHeld", "-1"],
    ["maxSymbolsHeld", "0x10"],
    ["earningsBlackoutDays", "7 days"],
  ])("%s rejects %j", (key, text) => {
    expect(fromDisplay(key, text)).toBeNull();
  });

  it("round-trips every value a limit allows (properties)", () => {
    for (const key of LIMIT_KEYS) {
      const { min, max, unit } = LIMIT_META[key];
      const value = unit === "ratio"
        ? fc.integer({ min: min * 100, max: max * 100 }).map((n) => n / 100)
        : fc.integer({ min, max });
      fc.assert(fc.property(value, (v) => fromDisplay(key, toDisplay(key, v)) === v), { numRuns: 200 });
    }
  });
});

describe("which way is riskier", () => {
  it.each(LIMIT_KEYS.filter((k) => !["minRewardToRisk", "earningsBlackoutDays"].includes(k)))("%s: raising is riskier", (key) => {
    const d = DEFAULT_LIMITS[key];
    expect(isRiskier(key, d, d + 1)).toBe(true);
    expect(isRiskier(key, d, d - 1)).toBe(false);
    expect(isRiskier(key, d, d)).toBe(false);
  });

  it.each(["minRewardToRisk", "earningsBlackoutDays"] as const)("%s: lowering is riskier", (key) => {
    const d = DEFAULT_LIMITS[key];
    expect(isRiskier(key, d, d - 0.25)).toBe(true);
    expect(isRiskier(key, d, d + 0.25)).toBe(false);
    expect(isRiskier(key, d, d)).toBe(false);
  });

  it("holding a bigger same-day loss counts as riskier", () => {
    expect(LIMIT_META.sameDayStopPct.riskier).toBe("up");
  });
});

describe("nextRegularOpen", () => {
  it.each([
    ["before the open on a weekday: that morning", "2026-12-21T13:00:00Z", "2026-12-21T14:30:00Z"],
    ["a minute before the open", "2026-12-21T14:29:00Z", "2026-12-21T14:30:00Z"],
    ["exactly at the open: the next day", "2026-12-21T14:30:00Z", "2026-12-22T14:30:00Z"],
    ["during regular hours", "2027-01-05T17:30:00Z", "2027-01-06T14:30:00Z"],
    ["after the close", "2027-01-05T22:00:00Z", "2027-01-06T14:30:00Z"],
    ["just after midnight ET on a weekday", "2027-01-06T05:01:00Z", "2027-01-06T14:30:00Z"],
    ["Friday evening: Monday", "2027-01-08T23:00:00Z", "2027-01-11T14:30:00Z"],
    ["Saturday: Monday", "2027-01-09T17:00:00Z", "2027-01-11T14:30:00Z"],
    ["late Sunday: Monday", "2027-01-11T04:59:00Z", "2027-01-11T14:30:00Z"],
    ["the Friday before daylight saving starts", "2027-03-12T22:00:00Z", "2027-03-15T13:30:00Z"],
    ["the Friday before daylight saving ends", "2027-11-05T21:00:00Z", "2027-11-08T14:30:00Z"],
    ["on the day daylight saving ends", "2027-11-07T12:00:00Z", "2027-11-08T14:30:00Z"],
  ])("%s", (_name, now, open) => {
    expect(nextRegularOpen(new Date(now)).toISOString()).toBe(new Date(open).toISOString());
  });

  it("is always a later weekday at 9:30 AM ET, within 4 days (properties)", () => {
    const instant = fc.integer({ min: Date.UTC(2020, 0, 1) / 1000, max: Date.UTC(2040, 0, 1) / 1000 }).map((s) => new Date(s * 1000));
    fc.assert(
      fc.property(instant, (now) => {
        const open = nextRegularOpen(now);
        const text = formatEt(open);
        return open > now && open.getTime() - now.getTime() <= 4 * 86_400_000 && text.includes("9:30 AM") && !/^(Sat|Sun)/.test(text);
      }),
      { numRuns: 500 },
    );
  });

  it("formats the time for messages", () => {
    expect(formatEt(WED_OPEN)).toBe("Wed, Jan 6, 9:30 AM ET");
  });
});

describe("effective and pending values", () => {
  it("uses the defaults with no changes", () => {
    expect(effectiveOverrides([], TUE_NOON)).toEqual({});
    expect(currentValues([], TUE_NOON)).toEqual(DEFAULT_LIMITS);
    expect(pendingChanges([], TUE_NOON)).toEqual([]);
  });

  it("doesn't apply a raise before the open, and does from the open", () => {
    const raise = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: WED_OPEN });
    expect(currentValues([raise], new Date(WED_OPEN.getTime() - 1)).maxOrderCents).toBe(10_000);
    expect(pendingChanges([raise], new Date(WED_OPEN.getTime() - 1))).toEqual([raise]);
    expect(currentValues([raise], WED_OPEN).maxOrderCents).toBe(15_000);
    expect(pendingChanges([raise], WED_OPEN)).toEqual([]);
  });

  it("ignores cancelled changes", () => {
    const raise = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: WED_OPEN, cancelledAt: TUE_NOON });
    expect(currentValues([raise], WED_OPEN).maxOrderCents).toBe(10_000);
    expect(pendingChanges([raise], TUE_NOON)).toEqual([]);
  });

  it("takes the latest change in effect, by when it took effect and then by id", () => {
    const a = row({ key: "maxOrderCents", newValue: 8_000, effectiveAt: new Date("2027-01-04T15:00:00Z") });
    const b = row({ key: "maxOrderCents", newValue: 7_000, effectiveAt: new Date("2027-01-05T15:00:00Z") });
    const c = row({ key: "maxOrderCents", newValue: 6_000, effectiveAt: new Date("2027-01-05T15:00:00Z") });
    expect(currentValues([c, b, a], TUE_NOON).maxOrderCents).toBe(6_000);
    // A raise from yesterday took effect this morning, after a lowering from yesterday afternoon took effect at once.
    const lower = row({ key: "collarBps", newValue: 50, effectiveAt: new Date("2027-01-04T20:00:00Z") });
    const raise = row({ key: "collarBps", newValue: 150, riskier: true, requestedAt: new Date("2027-01-04T16:00:00Z"), effectiveAt: new Date("2027-01-05T14:30:00Z") });
    expect(currentValues([raise, lower], TUE_NOON).collarBps).toBe(150);
  });

  it("passes unknown keys through so the whole set fails closed", () => {
    const stray = row({ key: "notALimit", newValue: 1 });
    expect(effectiveOverrides([stray], TUE_NOON)).toEqual({ notALimit: 1 });
    expect(resolveLimits(effectiveOverrides([stray], TUE_NOON)).ok).toBe(false);
    expect(currentValues([stray], TUE_NOON)).toEqual(DEFAULT_LIMITS);
  });

  it("shows the latest pending change per limit", () => {
    const first = row({ key: "maxOrderCents", newValue: 12_000, riskier: true, effectiveAt: WED_OPEN });
    const second = row({ key: "maxOrderCents", newValue: 13_000, riskier: true, effectiveAt: WED_OPEN });
    expect(pendingChanges([first, second], TUE_NOON)).toEqual([second]);
  });
});

describe("planEdit", () => {
  it("applies a lowering at once, with no PIN", () => {
    const plan = planEdit([], { maxOrderCents: 5_000 }, TUE_NOON);
    expect(plan).toEqual({
      ok: true, needsPin: false, cancel: [], opensAt: WED_OPEN,
      changes: [{ key: "maxOrderCents", oldValue: 10_000, newValue: 5_000, riskier: false, effectiveAt: TUE_NOON }],
    });
  });

  it("holds a raise until the next open and asks for the PIN", () => {
    const plan = planEdit([], { maxOrderCents: 15_000 }, TUE_NOON);
    expect(plan).toMatchObject({ ok: true, needsPin: true, changes: [{ key: "maxOrderCents", riskier: true, effectiveAt: WED_OPEN }] });
  });

  it("treats a lower reward-to-risk minimum and a shorter blackout as riskier", () => {
    expect(planEdit([], { minRewardToRisk: 1.1 }, TUE_NOON)).toMatchObject({ ok: true, needsPin: true });
    expect(planEdit([], { earningsBlackoutDays: 3 }, TUE_NOON)).toMatchObject({ ok: true, needsPin: true });
    expect(planEdit([], { minRewardToRisk: 2, earningsBlackoutDays: 10 }, TUE_NOON)).toMatchObject({ ok: true, needsPin: false });
  });

  it("needs the PIN when a save mixes safer and riskier changes", () => {
    const plan = planEdit([], { maxOrderCents: 9_000, collarBps: 200 }, TUE_NOON);
    expect(plan).toMatchObject({ ok: true, needsPin: true });
    if (!plan.ok) return;
    expect(plan.changes.map((c) => [c.key, c.riskier])).toEqual([["maxOrderCents", false], ["collarBps", true]]);
  });

  it("skips values that haven't changed, keeping a pending change to them", () => {
    const pending = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: WED_OPEN });
    expect(planEdit([pending], { ...DEFAULT_LIMITS }, TUE_NOON)).toEqual({ ok: true, changes: [], cancel: [], needsPin: false, opensAt: WED_OPEN });
  });

  it("replaces a pending raise when that limit gets a new value", () => {
    const pending = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: WED_OPEN });
    const lower = planEdit([pending], { maxOrderCents: 8_000 }, TUE_NOON);
    expect(lower).toMatchObject({ ok: true, needsPin: false, cancel: [pending.id], changes: [{ newValue: 8_000, effectiveAt: TUE_NOON }] });
    const other = planEdit([pending], { maxOrderCents: 20_000 }, TUE_NOON);
    expect(other).toMatchObject({ ok: true, needsPin: true, cancel: [pending.id], changes: [{ oldValue: 10_000, newValue: 20_000 }] });
  });

  it("resetting to the default is an ordinary change", () => {
    const lowered = row({ key: "maxOrderCents", newValue: 5_000, effectiveAt: new Date("2027-01-04T15:00:00Z") });
    expect(planEdit([lowered], { maxOrderCents: DEFAULT_LIMITS.maxOrderCents }, TUE_NOON)).toMatchObject({
      ok: true, needsPin: true, changes: [{ oldValue: 5_000, newValue: 10_000, riskier: true }],
    });
  });

  it.each<[LimitKey, number]>([
    ["maxOrderCents", 99],
    ["maxOrderCents", 100_000_001],
    ["maxDayTrades", 4],
    ["maxDayTrades", 0],
    ["sameDayStopPct", 149],
    ["minRewardToRisk", 0.99],
    ["minRewardToRisk", 10.01],
    ["maxSymbolsHeld", 2.5],
    ["maxSymbolsHeld", Number.NaN],
    ["maxSymbolsHeld", Number.POSITIVE_INFINITY],
  ])("rejects %s = %d with a plain message", (key, value) => {
    const plan = planEdit([], { [key]: value }, TUE_NOON);
    expect(plan).toEqual({ ok: false, problems: [expect.stringMatching(new RegExp(`^${LIMIT_META[key].label} must be from .+ to .+\\.$`))] });
  });

  it("rejects a set the rules don't allow, now", () => {
    const plan = planEdit([], { maxOrderCents: 1_000 }, TUE_NOON);
    expect(plan).toEqual({ ok: false, problems: ["Auto-trading's order maximum can't be above the normal one."] });
  });

  it("rejects a set that would break once pending changes apply, and says when", () => {
    // Pending: the extended-hours spread rises to the regular limit. Lowering the regular one now would leave extended above it at the open.
    const pending = row({ key: "maxSpreadBpsExtended", newValue: 50, riskier: true, effectiveAt: WED_OPEN });
    const plan = planEdit([pending], { maxSpreadBpsRegular: 40 }, TUE_NOON);
    expect(plan).toEqual({ ok: false, problems: ["The spread limit outside regular hours can't be looser than in regular hours from Wed, Jan 6, 9:30 AM ET."] });
    // Replacing the pending change in the same save fixes it.
    expect(planEdit([pending], { maxSpreadBpsRegular: 40, maxSpreadBpsExtended: 30 }, TUE_NOON)).toMatchObject({ ok: true, cancel: [pending.id] });
  });

  it("allows two related raises that only work together", () => {
    const plan = planEdit([], { maxOrderCents: 20_000, autoMaxOrderCents: 15_000 }, TUE_NOON);
    expect(plan).toMatchObject({ ok: true, needsPin: true });
  });

  it("refuses an auto-trading raise above the normal maximum, though it would only apply at the open", () => {
    expect(planEdit([], { autoMaxOrderCents: 15_000 }, TUE_NOON)).toEqual({
      ok: false, problems: ["Auto-trading's order maximum can't be above the normal one from Wed, Jan 6, 9:30 AM ET."],
    });
  });

  it("ignores limits it wasn't given", () => {
    expect(planEdit([], {}, TUE_NOON)).toMatchObject({ ok: true, changes: [] });
  });
});

describe("planCancel", () => {
  it("allows cancelling a pending change", () => {
    const raise = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: WED_OPEN });
    expect(planCancel([raise], raise.id, TUE_NOON)).toEqual({ ok: true });
  });

  it("refuses a change that isn't pending: in effect, cancelled or unknown", () => {
    const done = row({ key: "maxOrderCents", newValue: 15_000, riskier: true, effectiveAt: TUE_NOON });
    const cancelled = row({ key: "collarBps", newValue: 150, riskier: true, effectiveAt: WED_OPEN, cancelledAt: TUE_NOON });
    const gone = { ok: false, problems: ["That change isn't pending any more."] };
    expect(planCancel([done, cancelled], done.id, TUE_NOON)).toEqual(gone);
    expect(planCancel([done, cancelled], cancelled.id, TUE_NOON)).toEqual(gone);
    expect(planCancel([done, cancelled], 9_999, TUE_NOON)).toEqual(gone);
  });

  it("refuses cancelling one of two raises that depend on each other", () => {
    let rows: LimitChangeRow[] = [];
    rows = apply(rows, planEdit(rows, { maxOrderCents: 20_000, autoMaxOrderCents: 15_000 }, TUE_NOON), TUE_NOON);
    const normal = rows.find((r) => r.key === "maxOrderCents")!;
    const auto = rows.find((r) => r.key === "autoMaxOrderCents")!;
    expect(planCancel(rows, normal.id, TUE_NOON)).toEqual({
      ok: false, problems: [expect.stringContaining("auto-trading's order maximum can't be above the normal one")],
    });
    // Cancelling the auto one first, then the normal one, works.
    expect(planCancel(rows, auto.id, TUE_NOON)).toEqual({ ok: true });
    rows = rows.map((r) => (r.id === auto.id ? { ...r, cancelledAt: TUE_NOON } : r));
    expect(planCancel(rows, normal.id, TUE_NOON)).toEqual({ ok: true });
  });
});

describe("edits over time (properties)", () => {
  const limitValue = (key: LimitKey) => {
    const { min, max, unit } = LIMIT_META[key];
    const d = DEFAULT_LIMITS[key];
    if (unit === "ratio") return fc.integer({ min: min * 100, max: max * 100 }).map((n) => n / 100);
    // Mostly near the default, sometimes anywhere in range, so the cross-limit rules get exercised.
    return fc.oneof(fc.integer({ min: Math.max(min, d - 5), max: Math.min(max, d + 5) }), fc.integer({ min, max }));
  };
  const save = fc.record({
    gapMinutes: fc.integer({ min: 1, max: 4 * 24 * 60 }),
    values: fc.dictionary(fc.constantFrom(...LIMIT_KEYS), fc.constant(0)).chain((keys) =>
      fc.record(Object.fromEntries(Object.keys(keys).map((k) => [k, limitValue(k as LimitKey)])) as Record<string, fc.Arbitrary<number>>),
    ),
    cancelOne: fc.boolean(),
  });

  it("a riskier value never takes effect before the next open, and the set in force is always valid", { timeout: 30_000 }, () => {
    fc.assert(
      fc.property(fc.array(save, { minLength: 1, maxLength: 25 }), (saves) => {
        let rows: LimitChangeRow[] = [];
        let now = new Date("2027-01-04T05:00:00Z");
        const checkTimes: Date[] = [];
        for (const s of saves) {
          now = new Date(now.getTime() + s.gapMinutes * 60_000);
          if (s.cancelOne) {
            const p = pendingChanges(rows, now)[0];
            if (p && planCancel(rows, p.id, now).ok) rows = rows.map((r) => (r.id === p.id ? { ...r, cancelledAt: now } : r));
          }
          const before = currentValues(rows, now);
          const plan = planEdit(rows, s.values as Partial<Record<LimitKey, number>>, now);
          if (!plan.ok) continue;
          for (const c of plan.changes) {
            expect(c.oldValue).toBe(before[c.key]);
            expect(c.riskier).toBe(isRiskier(c.key, before[c.key], c.newValue));
            if (c.riskier) expect(c.effectiveAt.getTime()).toBe(nextRegularOpen(now).getTime());
            else expect(c.effectiveAt.getTime()).toBe(now.getTime());
          }
          rows = apply(rows, plan, now);
          checkTimes.push(now, new Date(plan.opensAt.getTime() - 1), plan.opensAt);
        }
        for (const t of checkTimes) {
          // Valid at every moment we looked, including just before and at each open.
          expect(resolveLimits(effectiveOverrides(rows, t)).ok).toBe(true);
        }
        for (const r of rows) {
          if (r.riskier) expect(r.effectiveAt.getTime()).toBeGreaterThanOrEqual(nextRegularOpen(r.requestedAt).getTime());
        }
      }),
      { numRuns: 300 },
    );
  });
});
