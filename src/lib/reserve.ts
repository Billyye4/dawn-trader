import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { etParts } from "@/lib/worker/schedule";

// The cash reserve: money kept back to pay your Claude subscription. Dawn never
// moves money. It shows the reserve on Today, reminds you to withdraw it before
// the billing day, and (from phase 5) the checklist never lets an order spend
// it. The amount changes in Settings, e.g. from $20 (Pro) to $100 (Max).
//
// Everything below is a pure function of the clock and the settings, except
// getReserve and setReserve, which read and write the one database row.

export interface ReserveConfig {
  amountCents: number;
  /** Day of the month the subscription is billed (1-31; clamped to short months). */
  dueDay: number;
  /** Days before the due day that the reminder starts showing. */
  remindDays: number;
}

export const DEFAULT_RESERVE: ReserveConfig = { amountCents: 2000, dueDay: 20, remindDays: 3 };

/** At or above this monthly return, the goal is called unrealistic for trading. */
export const REALISTIC_MONTHLY_RETURN = 0.1;

/** Validates the Settings form. The amount arrives in dollars, as typed. */
export const reserveInput = z.object({
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,5}(\.\d{1,2})?$/, "Enter an amount in dollars, like 20 or 100.")
    .transform((s) => Math.round(Number(s) * 100))
    .pipe(z.number().int().min(0).max(1_000_000, "The reserve can be at most $10,000.")),
  dueDay: z.coerce.number().int().min(1, "Pick a day from 1 to 31.").max(31, "Pick a day from 1 to 31."),
  remindDays: z.coerce.number().int().min(0, "Use 0 to 14 days.").max(14, "Use 0 to 14 days."),
});

export async function getReserve(db: PrismaClient | Prisma.TransactionClient): Promise<ReserveConfig> {
  const row = await db.cashReserve.findUnique({ where: { id: 1 } });
  return row ? { amountCents: row.amountCents, dueDay: row.dueDay, remindDays: row.remindDays } : DEFAULT_RESERVE;
}

/** Saves the reserve and appends the change to its history. Returns false if nothing changed. */
export async function setReserve(db: PrismaClient, next: ReserveConfig): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const old = await tx.cashReserve.findUnique({ where: { id: 1 } });
    if (old && old.amountCents === next.amountCents && old.dueDay === next.dueDay && old.remindDays === next.remindDays) {
      return false;
    }
    await tx.cashReserve.upsert({ where: { id: 1 }, create: { id: 1, ...next }, update: next });
    await tx.cashReserveChange.create({
      data: {
        oldAmountCents: old?.amountCents ?? null,
        newAmountCents: next.amountCents,
        oldDueDay: old?.dueDay ?? null,
        newDueDay: next.dueDay,
        oldRemindDays: old?.remindDays ?? null,
        newRemindDays: next.remindDays,
      },
    });
    return true;
  });
}

// ---- Calendar math on ET dates ("YYYY-MM-DD") ----

const DAY_MS = 24 * 60 * 60 * 1000;

function ymd(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y, m, d];
}

function fmt(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** The due date in a month, clamped to the month's last day (the 31st in February is the 28th or 29th). */
function dueIn(year: number, month: number, dueDay: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return fmt(year, month, Math.min(dueDay, last));
}

function addMonths(year: number, month: number, n: number): [number, number] {
  const index = year * 12 + (month - 1) + n;
  return [Math.floor(index / 12), (index % 12) + 1];
}

/** Whole days from one ET date to another. */
function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = ymd(from);
  const [ty, tm, td] = ymd(to);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / DAY_MS);
}

function nextDay(date: string): string {
  const [y, m, d] = ymd(date);
  const t = new Date(Date.UTC(y, m - 1, d) + DAY_MS);
  return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** The current billing cycle: from the day after the last due date through the next due date, in ET. */
export function billingCycle(now: Date, dueDay: number): { start: string; due: string; daysLeft: number } {
  const today = etParts(now).date;
  const [y, m] = ymd(today);
  const thisMonth = dueIn(y, m, dueDay);
  const due = today <= thisMonth ? thisMonth : dueIn(...addMonths(y, m, 1), dueDay);
  const [dy, dm] = ymd(due);
  const previous = dueIn(...addMonths(dy, dm, -1), dueDay);
  return { start: nextDay(previous), due, daysLeft: daysBetween(today, due) };
}

export interface ReserveStatus {
  reserveCents: number;
  /** Cash above the reserve: what trading may use. */
  availableCents: number;
  /** How far cash is below the reserve. */
  shortCents: number;
  /** The next billing date in ET, "YYYY-MM-DD". */
  due: string;
  daysUntilDue: number;
  /** True from `remindDays` before the due date through the due date itself. */
  remind: boolean;
}

export function reserveStatus(cashDollars: number, now: Date, cfg: ReserveConfig): ReserveStatus {
  const cashCents = Math.round(cashDollars * 100);
  const { due, daysLeft } = billingCycle(now, cfg.dueDay);
  return {
    reserveCents: cfg.amountCents,
    availableCents: Math.max(0, cashCents - cfg.amountCents),
    shortCents: Math.max(0, cfg.amountCents - cashCents),
    due,
    daysUntilDue: daysLeft,
    remind: cfg.amountCents > 0 && daysLeft <= cfg.remindDays,
  };
}

export interface CycleGoal {
  goalCents: number;
  /** Realized P/L after costs this cycle. Zero until phase 5 records fills. */
  earnedCents: number;
  start: string;
  due: string;
  daysLeft: number;
  /** The goal as a share of the account's value, or null for an empty account. */
  requiredMonthlyReturn: number | null;
  realistic: boolean;
}

/**
 * Progress toward earning the reserve within the billing cycle. Earnings count
 * realized trading P/L only, never a change in account value, which would
 * count deposits as profit until cash flows are recorded.
 */
export function cycleGoal(now: Date, cfg: ReserveConfig, accountValueDollars: number, earnedCents = 0): CycleGoal {
  const { start, due, daysLeft } = billingCycle(now, cfg.dueDay);
  const valueCents = Math.round(accountValueDollars * 100);
  const required = valueCents > 0 ? cfg.amountCents / valueCents : null;
  return {
    goalCents: cfg.amountCents,
    earnedCents,
    start,
    due,
    daysLeft,
    requiredMonthlyReturn: required,
    realistic: required !== null && required < REALISTIC_MONTHLY_RETURN,
  };
}
