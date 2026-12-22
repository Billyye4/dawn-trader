import { closeMinutes, isTradingDay, nextTradingDay } from "@/lib/market-calendar";
import { etParts, etToUtc } from "@/lib/worker/schedule";

// How long a suggestion waits for your answer: until the regular market closes
// (4 PM ET, or 1 PM on a short day). One made at or after the close, or on a
// closed day, waits until the next trading day's close. Worked out from when
// it was made and never stored, so nothing has to run for it to expire.

/** The ET date a suggestion's window ends on. */
export function answerDay(createdAt: Date): string {
  const { date, minutes } = etParts(createdAt);
  return isTradingDay(date) && minutes < closeMinutes(date) ? date : nextTradingDay(date);
}

export function expiresAt(createdAt: Date): Date {
  const day = answerDay(createdAt);
  return etToUtc(day, closeMinutes(day));
}

export const isExpired = (createdAt: Date, now: Date): boolean => now.getTime() >= expiresAt(createdAt).getTime();

/** "3 h 10 m left", "12 m left", "under a minute left". */
export function timeLeft(until: Date, now: Date): string {
  const minutes = Math.floor((until.getTime() - now.getTime()) / 60_000);
  if (minutes < 1) return "under a minute left";
  const h = Math.floor(minutes / 60);
  return h === 0 ? `${minutes} m left` : `${h} h ${minutes % 60} m left`;
}

/** Longest possible wait: made just after a Friday close before a holiday Monday, with room to spare. */
export const LONGEST_WAIT_MS = 7 * 24 * 60 * 60_000;
