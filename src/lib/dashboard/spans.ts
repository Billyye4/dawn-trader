import { addDays } from "@/lib/et-date";

// Time spans for the charts, as plain date math on "YYYY-MM-DD" strings. Used
// in the browser too, so nothing here reads the database.

/** The same day of the month, some months earlier, or that month's last day if it's shorter. */
export function monthsBack(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** The spans on a symbol's candle chart. */
export const CANDLE_SPANS = [
  { label: "1M", months: 1 },
  { label: "3M", months: 3 },
  { label: "6M", months: 6 },
  { label: "1Y", months: 12 },
  { label: "All", months: null },
] as const;
export type CandleSpan = (typeof CANDLE_SPANS)[number]["label"];

/** Where a span starts in a list of candles, counted back from the last one. */
export function spanStart(candles: readonly { time: string }[], span: CandleSpan): number {
  const months = CANDLE_SPANS.find((s) => s.label === span)!.months;
  const last = candles.at(-1);
  if (months === null || !last) return 0;
  const from = addDays(monthsBack(last.time, months), 1);
  return candles.findIndex((c) => c.time >= from);
}

/** One trading day of a stock's price, for the chart's 1D button. */
export interface DayLine {
  /** The trading day, "YYYY-MM-DD". */
  day: string;
  points: TimePoint[];
  /** The close before that day, from the broker, or null when it gave none. */
  previousClose: number | null;
  change: { amount: number; fraction: number } | null;
}

/** A quarter hour of market time, on the same clock as TimePoint, with its candle if there is one. */
export type DaySlot = { time: number } | { time: number; open: number; high: number; low: number; close: number; volume: number };

/** The past week's 15-minute candles, for the chart's 1W button. */
export interface WeekCandles {
  /** The trading days shown, "YYYY-MM-DD", oldest first. */
  days: string[];
  slots: DaySlot[];
  /** The daily close before the first day, or null when it isn't stored. */
  previousClose: { day: string; value: number } | null;
  /** From that close, or else from the first day's open, to the last candle's close. */
  change: { amount: number; fraction: number };
}

/** The spans on the account chart. */
export const ACCOUNT_SPANS = ["1D", "1W", "1M", "YTD", "5Y", "All"] as const;
export type AccountSpanLabel = (typeof ACCOUNT_SPANS)[number];

export interface TimePoint {
  /**
   * When, in market time. Seconds as if market time were UTC, which is how the
   * chart library takes a local clock, or a date when there's one point a day.
   */
  time: number | string;
  value: number;
}

export interface AccountSpan {
  label: AccountSpanLabel;
  points: TimePoint[];
  /** Last value less the first, or null with fewer than two points. */
  change: number | null;
  /** What `change` covers: "today", "in the past week", or "since Dec 17" when the readings start later than the span. */
  over: string;
}
