import type { PrismaClient } from "@/generated/prisma/client";
import { etParts } from "@/lib/worker/schedule";
import { answerDay } from "./expiry";

// Did your Yes picks do better than your No picks? Measured the way
// docs/research/practice-answers.md fixed before the first answer: from the
// close of the day your answer was due to the close 5 trading days later,
// against SPY over the same days. Starting at that close means nobody gains
// by answering late in the day. Agent scores aren't touched.

export const PRACTICE_DAYS = 5;
/** Below this many scored picks in either group, no comparison is drawn. */
export const PRACTICE_MIN = 10;

export interface PracticeRow {
  symbol: string;
  /** The ET date the answer was due. */
  day: string;
  yes: boolean;
  /** Percent against SPY, or null while it's waiting for prices. */
  excessPct: number | null;
}

export interface PracticeGroup {
  answered: number;
  scored: number;
  meanExcessPct: number | null;
  beatSpy: number;
}

export interface PracticeResult {
  yes: PracticeGroup;
  no: PracticeGroup;
  enough: boolean;
}

/** The same stock, day and answer counts once: the morning and midday runs often pick the same one. */
export function comparePractice(rows: readonly PracticeRow[]): PracticeResult {
  const unique = [...new Map(rows.map((r) => [`${r.symbol} ${r.day} ${r.yes}`, r])).values()];
  const group = (yes: boolean): PracticeGroup => {
    const mine = unique.filter((r) => r.yes === yes);
    const scored = mine.flatMap((r) => (r.excessPct === null ? [] : [r.excessPct]));
    return {
      answered: mine.length, scored: scored.length, beatSpy: scored.filter((x) => x > 0).length,
      meanExcessPct: scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null,
    };
  };
  const [yes, no] = [group(true), group(false)];
  return { yes, no, enough: yes.scored >= PRACTICE_MIN && no.scored >= PRACTICE_MIN };
}

export async function loadPractice(db: PrismaClient, now: Date): Promise<PracticeResult> {
  const answers = await db.practiceAnswer.findMany({ include: { suggestion: { include: { run: { select: { benchmark: true } } } } }, orderBy: { suggestionId: "asc" } });
  const today = new Date(`${etParts(now).date}T00:00:00Z`); // today's bar isn't final yet
  const rows: PracticeRow[] = [];
  for (const a of answers) {
    const { symbol, createdAt, run } = a.suggestion;
    const day = answerDay(createdAt);
    rows.push({ symbol, day, yes: a.yes, excessPct: run.benchmark ? await excess(db, symbol, run.benchmark, new Date(`${day}T00:00:00Z`), today) : null });
  }
  return comparePractice(rows);
}

async function excess(db: PrismaClient, symbol: string, benchmark: string, start: Date, today: Date): Promise<number | null> {
  // The benchmark is the calendar, as in the agent's own scoring: a missing stock price stays pending.
  const bars = await db.bar.findMany({ where: { symbol: benchmark, interval: "day", ts: { gte: start, lt: today } }, orderBy: { ts: "asc" }, take: PRACTICE_DAYS + 1 });
  const [first, last] = [bars[0], bars[PRACTICE_DAYS]];
  if (!first || !last || first.ts.getTime() !== start.getTime() || first.close <= 0) return null;
  const at = (ts: Date) => db.bar.findUnique({ where: { symbol_interval_ts: { symbol, interval: "day", ts } } });
  const [from, to] = await Promise.all([at(first.ts), at(last.ts)]);
  if (!from || !to || from.close <= 0) return null;
  return (to.close / from.close - last.close / first.close) * 100;
}
