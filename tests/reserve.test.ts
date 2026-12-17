import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  billingCycle,
  cycleGoal,
  DEFAULT_RESERVE,
  getReserve,
  reserveInput,
  reserveStatus,
  setReserve,
} from "@/lib/reserve";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

/** Noon ET on an ET date (December is EST, UTC−5). */
const noonEt = (date: string) => new Date(`${date}T17:00:00Z`);

describe("billing cycle", () => {
  it("runs from the day after one due date through the next", () => {
    expect(billingCycle(noonEt("2026-12-17"), 20)).toEqual({ start: "2026-11-21", due: "2026-12-20", daysLeft: 3 });
    expect(billingCycle(noonEt("2026-12-20"), 20)).toEqual({ start: "2026-11-21", due: "2026-12-20", daysLeft: 0 });
    expect(billingCycle(noonEt("2026-12-21"), 20)).toEqual({ start: "2026-12-21", due: "2027-01-20", daysLeft: 30 });
  });

  it("clamps a day past the month's end to its last day", () => {
    expect(billingCycle(noonEt("2027-02-10"), 31)).toMatchObject({ start: "2027-02-01", due: "2027-02-28" });
    expect(billingCycle(noonEt("2027-03-01"), 31)).toMatchObject({ start: "2027-03-01", due: "2027-03-31" });
    expect(billingCycle(noonEt("2028-02-10"), 31)).toMatchObject({ due: "2028-02-29" });
  });

  it("uses the ET date, not the UTC one", () => {
    // 01:00 UTC on Dec 21 is still the evening of Dec 20 in New York.
    expect(billingCycle(new Date("2026-12-21T01:00:00Z"), 20)).toMatchObject({ due: "2026-12-20", daysLeft: 0 });
  });
});

describe("reserve status", () => {
  it("splits cash into the reserve and what trading may use", () => {
    const s = reserveStatus(120.5, noonEt("2026-12-01"), DEFAULT_RESERVE);
    expect(s).toMatchObject({ reserveCents: 2000, availableCents: 10050, shortCents: 0 });
  });

  it("reports how far cash is short of the reserve", () => {
    const s = reserveStatus(12.5, noonEt("2026-12-01"), DEFAULT_RESERVE);
    expect(s).toMatchObject({ availableCents: 0, shortCents: 750 });
  });

  it("reminds from remindDays before the due date through the due date", () => {
    expect(reserveStatus(50, noonEt("2026-12-16"), DEFAULT_RESERVE).remind).toBe(false);
    expect(reserveStatus(50, noonEt("2026-12-17"), DEFAULT_RESERVE).remind).toBe(true);
    expect(reserveStatus(50, noonEt("2026-12-20"), DEFAULT_RESERVE).remind).toBe(true);
    const after = reserveStatus(50, noonEt("2026-12-21"), DEFAULT_RESERVE);
    expect(after).toMatchObject({ remind: false, due: "2027-01-20" });
  });

  it("never reminds for a zero reserve", () => {
    expect(reserveStatus(50, noonEt("2026-12-20"), { ...DEFAULT_RESERVE, amountCents: 0 }).remind).toBe(false);
  });
});

describe("cycle goal", () => {
  it("states the monthly return the goal needs, and whether that is realistic", () => {
    expect(cycleGoal(noonEt("2026-12-17"), DEFAULT_RESERVE, 2000)).toMatchObject({
      goalCents: 2000,
      earnedCents: 0,
      daysLeft: 3,
      requiredMonthlyReturn: 0.01,
      realistic: true,
    });
    const small = cycleGoal(noonEt("2026-12-17"), DEFAULT_RESERVE, 25);
    expect(small.requiredMonthlyReturn).toBe(0.8);
    expect(small.realistic).toBe(false);
  });

  it("has no required return for an empty account", () => {
    expect(cycleGoal(noonEt("2026-12-17"), DEFAULT_RESERVE, 0)).toMatchObject({ requiredMonthlyReturn: null, realistic: false });
  });

  it("scales with the reserve, e.g. $100 for a Max plan", () => {
    const max = cycleGoal(noonEt("2026-12-17"), { ...DEFAULT_RESERVE, amountCents: 10000 }, 2000);
    expect(max.requiredMonthlyReturn).toBe(0.05);
  });
});

describe("settings input", () => {
  const parse = (amount: string, dueDay = "20", remindDays = "3") => reserveInput.safeParse({ amount, dueDay, remindDays });

  it("accepts dollars and stores cents", () => {
    expect(parse("20").data).toEqual({ amount: 2000, dueDay: 20, remindDays: 3 });
    expect(parse("100.5").data?.amount).toBe(10050);
    expect(parse("0").data?.amount).toBe(0);
  });

  it("rejects amounts and days out of range", () => {
    for (const bad of ["", "-5", "abc", "20.123", "10000.01", "999999"]) expect(parse(bad).success).toBe(false);
    expect(parse("20", "0").success).toBe(false);
    expect(parse("20", "32").success).toBe(false);
    expect(parse("20", "20", "15").success).toBe(false);
  });
});

describe("stored reserve", () => {
  beforeEach(async () => {
    await db.cashReserveChange.deleteMany();
    await db.cashReserve.deleteMany();
  });

  it("uses the defaults until a reserve is saved", async () => {
    expect(await getReserve(db)).toEqual(DEFAULT_RESERVE);
  });

  it("saves a change and appends it to the history", async () => {
    expect(await setReserve(db, { amountCents: 10000, dueDay: 20, remindDays: 3 })).toBe(true);
    expect(await getReserve(db)).toEqual({ amountCents: 10000, dueDay: 20, remindDays: 3 });
    expect(await setReserve(db, { amountCents: 2000, dueDay: 15, remindDays: 5 })).toBe(true);

    const history = await db.cashReserveChange.findMany({ orderBy: { id: "asc" } });
    expect(history.map((h) => [h.oldAmountCents, h.newAmountCents, h.oldDueDay, h.newDueDay])).toEqual([
      [null, 10000, null, 20],
      [10000, 2000, 20, 15],
    ]);
  });

  it("records nothing when the values didn't change", async () => {
    await setReserve(db, DEFAULT_RESERVE);
    expect(await setReserve(db, DEFAULT_RESERVE)).toBe(false);
    expect(await db.cashReserveChange.count()).toBe(1);
  });
});
