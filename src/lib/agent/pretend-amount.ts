import { z } from "zod";

// The pretend amount per pick that dollar scoring uses (Settings > Pretend
// amount). It's a display choice, not money: it's kept in a browser cookie, and
// nothing that sizes, checks or places an order may read it.

export const MIN_PRETEND_CENTS = 100;
export const MAX_PRETEND_CENTS = 1_000_000;
export const DEFAULT_PRETEND_CENTS = 10_000;

const RANGE = "Use $1 to $10,000.";

/** Validates the Settings form. The amount arrives in dollars, as typed. */
export const pretendInput = z
  .string("Enter an amount in dollars, like 100.")
  .trim()
  .regex(/^\d{1,5}(\.\d{1,2})?$/, "Enter an amount in dollars, like 100.")
  .transform((s) => Math.round(Number(s) * 100))
  .pipe(z.number().int().min(MIN_PRETEND_CENTS, RANGE).max(MAX_PRETEND_CENTS, RANGE));

/** The cookie's value in cents. Missing, malformed or out of range falls back to the default. */
export function pretendFromCookie(value: string | undefined): number {
  if (value === undefined || !/^[1-9]\d{0,8}$/.test(value)) return DEFAULT_PRETEND_CENTS;
  const cents = Number(value);
  return cents >= MIN_PRETEND_CENTS && cents <= MAX_PRETEND_CENTS ? cents : DEFAULT_PRETEND_CENTS;
}

/** "$100", or "$12.50" when there are cents. */
export function pretendLabel(cents: number): string {
  return (cents / 100).toLocaleString("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  });
}
