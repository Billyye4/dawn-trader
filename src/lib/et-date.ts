import { etParts } from "@/lib/worker/schedule";

// Calendar dates in US Eastern time, as YYYY-MM-DD strings. Earnings dates are
// ET calendar dates, so the earnings rule compares them as strings, which sort
// the same way as the dates they name.

/** The ET calendar date of an instant. */
export const etDate = (d: Date): string => etParts(d).date;

/** Whether a string is a YYYY-MM-DD date that really exists (not 2027-02-30). */
export function isEtDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

/** A YYYY-MM-DD date moved by whole days (negative moves back). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
