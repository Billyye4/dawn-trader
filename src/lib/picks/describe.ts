import { signedPercent } from "@/lib/format";
import { PICKS_V1 } from "./policy";
import type { Judgement, ScoredPick } from "./score";

// Plain words for the Picks page.

/** Percentage points with a sign: "+3.20 points". */
export const points = (value: number | null): string | null => (value === null ? null : `${signedPercent(value / 100).replace("%", "")} points`);

const dayFormat = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
/** "Tuesday, Jan 5". */
const dayName = (date: string) => dayFormat.format(new Date(`${date}T00:00:00Z`));

/** Where a pick's one-month score stands. */
export function monthStatus(p: ScoredPick): string {
  if (p.withdrawnAt) return "Withdrawn, so it isn't scored.";
  if (p.start === null || p.elapsed === null) return `Scoring starts at the close on ${dayName(p.startDay)}.`;
  if (p.month.spy === null) {
    return p.elapsed < PICKS_V1.days ? `Day ${p.elapsed} of ${PICKS_V1.days}.` : "Waiting for a price that's missing or being checked.";
  }
  const spy = `${points(p.month.spy)} against SPY after a month`;
  if (p.month.similar !== null) return `${spy}, and ${points(p.month.similar)} against similar stocks.`;
  return p.similarTo ? `${spy}. Waiting for a similar stock's price.` : `${spy}. Not enough history to compare it with similar stocks, so it doesn't count toward the verdict.`;
}

/** What the published check says so far. */
export function verdictText(j: Judgement): string {
  switch (j.verdict) {
    case "collecting":
      return `Too few to judge yet: ${j.picks} of ${PICKS_V1.minPicks} scored picks, from ${j.days} of ${PICKS_V1.minDays} days and ${j.stretches} of ${PICKS_V1.minStretches} one-month stretches. These averages are mostly luck.`;
    case "not-enough":
      return `Not enough data by ${PICKS_V1.deadline}: ${j.picks} scored picks from ${j.stretches} one-month stretches. No verdict is given.`;
    case "pass":
      return `Passed on ${j.judgedOn}, over ${j.picks} picks: ahead of SPY and of similar stocks, by more than luck usually explains. Nothing changes by itself.`;
    case "fail":
      return `Didn't pass on ${j.judgedOn}, over ${j.picks} picks. That means no evidence of an edge, not proof that there's none.`;
  }
}
