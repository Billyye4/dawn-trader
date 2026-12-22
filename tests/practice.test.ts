// Practice answers: who can give one, and how Yes is compared with No. All
// prices and symbols are made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { comparePractice, loadPractice, PRACTICE_MIN, type PracticeRow } from "@/lib/approvals/practice";
import { answerPractice, liveApproval, openApprovals } from "@/lib/approvals/store";
import { turnOn } from "@/lib/kill-switch";
import { testDb } from "./helpers/db";
import { addPick, NOW, reset } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);
beforeEach(() => reset(db));

const DAYS = ["2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08", "2027-01-11", "2027-01-12", "2027-01-13"];
const bars = async (symbol: string, closes: (number | null)[]) => {
  await db.symbol.upsert({ where: { symbol }, create: { symbol }, update: {} });
  await db.bar.createMany({ data: closes.flatMap((c, i) => (c === null ? [] : [{ symbol, interval: "day", ts: new Date(`${DAYS[i]}T00:00:00Z`), open: c, high: c, low: c, close: c, volume: 1, fetchedAt: NOW }])) });
};
const AFTER = new Date("2027-01-13T15:00:00Z");
const research = (over: object = {}) => addPick(db, { policy: "screen-only", ...over });

describe("answering", () => {
  it("saves a yes or no once, and it can never be read as an approval", async () => {
    const [a, b] = [await research(), await research()];
    expect(await answerPractice(db, a.id, true, NOW)).toEqual({ ok: true, message: "Practice answer saved: Yes." });
    expect(await answerPractice(db, b.id, false, NOW)).toMatchObject({ ok: true });
    expect((await answerPractice(db, a.id, false, NOW)).message).toMatch(/already answered/);
    expect((await db.practiceAnswer.findMany({ orderBy: { suggestionId: "asc" } })).map((p) => p.yes)).toEqual([true, false]);
    expect(await db.approval.count()).toBe(0);
    expect(await openApprovals(db, NOW)).toEqual([]);
    expect(await liveApproval(db, a.id, NOW)).toBeNull();
  });

  it("keeps the first of two clicks", async () => {
    const { id } = await research();
    const both = await Promise.all([answerPractice(db, id, true, NOW), answerPractice(db, id, false, NOW)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await db.practiceAnswer.count()).toBe(1);
  });

  it("refuses a late answer, a gated pick, a baseline and an unknown one", async () => {
    const { id } = await research();
    expect((await answerPractice(db, id, true, new Date("2027-01-05T21:00:00Z"))).message).toMatch(/expired/);
    expect((await answerPractice(db, (await addPick(db)).id, true, NOW)).ok).toBe(false);
    expect((await answerPractice(db, (await research({ source: "random" })).id, true, NOW)).ok).toBe(false);
    expect((await answerPractice(db, 999_999, true, NOW)).ok).toBe(false);
    expect(await db.practiceAnswer.count()).toBe(0);
  });

  it("still works while the kill switch is on: nothing is bought", async () => {
    await turnOn(db, "you", NOW);
    expect((await answerPractice(db, (await research()).id, true, NOW)).ok).toBe(true);
  });
});

describe("measuring", () => {
  it("runs from that day's close to the close 5 trading days later, against the benchmark", async () => {
    const { id } = await research(); // suggested at $20
    await answerPractice(db, id, true, NOW);
    await bars("BENCH", [90, 100, 1, 1, 1, 1, 102, 500]);
    await bars("TEST", [10, 25, 1, 1, 1, 1, 27.5, 900]);
    const r = await loadPractice(db, AFTER);
    expect(r.yes).toMatchObject({ answered: 1, scored: 1, beatSpy: 1 });
    expect(r.yes.meanExcessPct).toBeCloseTo(8); // 25 to 27.5 is +10%, the benchmark +2%; the $20 suggestion price plays no part
    expect(r.no).toEqual({ answered: 0, scored: 0, beatSpy: 0, meanExcessPct: null });
  });

  it.each([
    ["the fifth day isn't finished", [1, 100, 1, 1, 1, 1, 102], [1, 25, 1, 1, 1, 1, 27], "2027-01-12T22:00:00Z"],
    ["the stock has no price on the fifth day", [1, 100, 1, 1, 1, 1, 102], [1, 25, 1, 1, 1, 1, null], "2027-01-13T15:00:00Z"],
    ["the stock has no price on the first day", [1, 100, 1, 1, 1, 1, 102], [1, null, 1, 1, 1, 1, 27], "2027-01-13T15:00:00Z"],
    ["the benchmark has no price on the first day", [1, null, 1, 1, 1, 1, 102, 103], [1, 25, 1, 1, 1, 1, 27, 28], "2027-01-14T15:00:00Z"],
  ])("waits when %s", async (_name, bench, stock, at) => {
    await answerPractice(db, (await research()).id, true, NOW);
    await bars("BENCH", bench); await bars("TEST", stock);
    expect((await loadPractice(db, new Date(at))).yes).toMatchObject({ answered: 1, scored: 0, meanExcessPct: null });
  });

  it("starts a pick made after the close at the next day's close, and skips one with no benchmark", async () => {
    await answerPractice(db, (await research({ createdAt: new Date("2027-01-04T22:00:00Z") })).id, false, NOW);
    await answerPractice(db, (await research({ benchmark: null })).id, true, NOW);
    await bars("BENCH", [1, 100, 1, 1, 1, 1, 100]); await bars("TEST", [1, 20, 1, 1, 1, 1, 18]);
    const r = await loadPractice(db, AFTER);
    expect(r.no.meanExcessPct).toBeCloseTo(-10);
    expect(r.yes).toMatchObject({ answered: 1, scored: 0 });
  });
});

describe("comparing", () => {
  const rows = (yes: number, no: number): PracticeRow[] => [
    ...Array.from({ length: yes }, (_, i) => ({ symbol: `Y${i}`, day: "2027-01-05", yes: true, excessPct: 1 })),
    ...Array.from({ length: no }, (_, i) => ({ symbol: `N${i}`, day: "2027-01-05", yes: false, excessPct: -1 })),
  ];
  it("draws no conclusion until both groups have enough scored picks", () => {
    expect(comparePractice(rows(PRACTICE_MIN, PRACTICE_MIN)).enough).toBe(true);
    expect(comparePractice(rows(PRACTICE_MIN - 1, 50)).enough).toBe(false);
    expect(comparePractice(rows(50, PRACTICE_MIN - 1)).enough).toBe(false);
    expect(comparePractice([...rows(50, 9), { symbol: "Z", day: "2027-01-05", yes: false, excessPct: null }]).enough).toBe(false);
  });
  it("counts the same stock, day and answer once", () => {
    const one = { symbol: "A", day: "2027-01-05", yes: true, excessPct: 4 };
    const r = comparePractice([one, one, { ...one, day: "2027-01-06", excessPct: -2 }, { ...one, yes: false }]);
    expect(r.yes).toEqual({ answered: 2, scored: 2, beatSpy: 1, meanExcessPct: 1 });
    expect(r.no.answered).toBe(1);
  });
  it("is empty with no answers", async () => {
    expect(await loadPractice(db, NOW)).toEqual({ yes: { answered: 0, scored: 0, beatSpy: 0, meanExcessPct: null }, no: { answered: 0, scored: 0, beatSpy: 0, meanExcessPct: null }, enough: false });
  });
});
