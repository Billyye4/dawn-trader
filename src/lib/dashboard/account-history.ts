import type { PrismaClient } from "@/generated/prisma/client";
import { addDays, etDate } from "@/lib/et-date";
import { etToUtc } from "@/lib/worker/schedule";
import { onTheClock } from "./clock";
import { ACCOUNT_SPANS, monthsBack, type AccountSpan, type AccountSpanLabel, type TimePoint } from "./spans";
import { thin } from "./today";

// The account value over time, for the chart on Today. Dawn only knows the
// readings it took itself: the broker gives today's value, not past ones.
// Nothing records money moved in or out, so a change here isn't a return.

/** The most points sent to the page for one span. */
export const MAX_INTRADAY = 160;
export const MAX_DAYS = 500;

const NAMES: Record<Exclude<AccountSpanLabel, "All">, string> = { "1D": "today", "1W": "in the past week", "1M": "in the past month", YTD: "this year", "5Y": "in the past 5 years" };

/**
 * The first market day of a span ending `today`. The span is measured from the
 * last reading before that day, so a week runs from close to close.
 */
export function firstDay(span: AccountSpanLabel, today: string): string | null {
  if (span === "1D") return today;
  if (span === "1W") return addDays(today, -6);
  if (span === "1M") return addDays(monthsBack(today, 1), 1);
  if (span === "YTD") return `${today.slice(0, 4)}-01-01`;
  if (span === "5Y") return addDays(monthsBack(today, 60), 1);
  return null;
}

interface Reading {
  ts: Date;
  accountValue: number;
}

/** The last reading of each market day, oldest first. */
function lastOfDays(rows: readonly Reading[]): TimePoint[] {
  const out: TimePoint[] = [];
  let ends = 0; // when the day of the last point ends
  for (const { ts, accountValue: value } of rows) {
    if (ts.getTime() < ends) {
      out[out.length - 1].value = value;
      continue;
    }
    const time = etDate(ts);
    ends = etToUtc(addDays(time, 1), 0).getTime();
    out.push({ time, value });
  }
  return out;
}

const day = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const dayAndYear = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const since = (date: string, today: string) => `since ${(date.slice(0, 4) === today.slice(0, 4) ? day : dayAndYear).format(new Date(`${date}T00:00:00Z`))}`;

/** One span of readings, which are oldest first and none later than `today`. */
export function accountSpan(label: AccountSpanLabel, rows: readonly Reading[], today: string): AccountSpan {
  const start = firstDay(label, today);
  const from = start === null ? 0 : etToUtc(start, 0).getTime();
  const inside = rows.findIndex((r) => r.ts.getTime() >= from);
  const before = inside === -1 ? rows.length - 1 : inside - 1; // the last reading before the span, if any
  const used = rows.slice(Math.max(0, before));
  const daily = label !== "1D" && label !== "1W";
  const points = daily ? thin(lastOfDays(used), MAX_DAYS) : thin(onTheClock(used.map((r) => ({ ts: r.ts, value: r.accountValue }))), MAX_INTRADAY);
  // A day's point is its last reading. When the readings only start inside the span, that would skip the first day's
  // change, so it starts from the very first one, and every such span shows the same change.
  if (daily && points.length > 1) points[0].value = used[0].accountValue;
  const change = points.length < 2 ? null : points[points.length - 1].value - points[0].value;
  const name = label !== "All" && before >= 0 ? NAMES[label] : used.length > 0 ? since(etDate(used[0].ts), today) : "";
  return { label, points, change, over: name };
}

export async function accountHistory(db: PrismaClient, now: Date): Promise<AccountSpan[]> {
  const rows = await db.portfolioSnapshot.findMany({ where: { ts: { lte: now } }, orderBy: { ts: "asc" }, select: { ts: true, accountValue: true } });
  return ACCOUNT_SPANS.map((label) => accountSpan(label, rows, etDate(now)));
}
