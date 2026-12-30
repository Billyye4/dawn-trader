import { z } from "zod";

// Risk limits for the phase 5 checklist (ARCHITECTURE.md, "6. Checklist" and
// "Approvals and limits"). Every number the checklist enforces lives here, in
// one validated object, so no rule hard-codes a limit and editing one later
// (the risk panel, with its PIN and next-session delay) only means storing a
// new value. Money is integer cents and percentages are basis points
// (100 bps = 1%), so comparisons are exact.

const int = (min: number, max: number) => z.number().int().min(min).max(max);

const limitsShape = z
  .object({
    /** Risk per trade, as a share of equity: the most a stop-out may lose. */
    riskPerTradeBps: int(1, 500),
    /** Largest single order. Also capped by the .env ceiling. */
    maxOrderCents: int(100, 100_000_000),
    /** Largest position after a fill, as a share of equity. */
    maxPositionBps: int(100, 10_000),
    /**
     * Largest stock theme after a fill, as a share of equity. Stocks in one
     * theme tend to fall together (src/lib/stock-themes/).
     */
    maxThemeBps: int(100, 10_000),
    /** Distinct symbols held at once. Adding to a symbol already held uses no new slot. */
    maxSymbolsHeld: int(1, 50),
    /** Realized loss over the last 24 hours, as a share of equity. */
    maxDailyLossBps: int(1, 5_000),
    maxOrdersPer24h: int(1, 100),
    maxOrdersPer10m: int(1, 20),
    /**
     * Minutes a buy order may stay open without filling before Dawn cancels the
     * rest. A late fill often means the price is falling, so longer is riskier.
     */
    entryOrderMinutes: int(1, 60),
    /** Price collar: an order's limit price stays this close to the last trade. */
    collarBps: int(1, 1_000),
    maxQuoteAgeSeconds: int(1, 300),
    maxSpreadBpsRegular: int(1, 1_000),
    /** Outside regular hours; never looser than regular hours. */
    maxSpreadBpsExtended: int(1, 1_000),
    /** Reward over risk at the order's limit price. */
    minRewardToRisk: z.number().finite().min(1).max(10),
    /** Auto-trading's own, tighter limits. */
    autoMaxOrderCents: int(100, 100_000_000),
    autoMaxEntriesPerDay: int(1, 20),
    /**
     * No new entry when the symbol reports earnings from today through this
     * many calendar days ahead. The calendar fetch reaches 23 days ahead, so
     * 14 is the most it can cover even after a long weekend.
     */
    earningsBlackoutDays: int(1, 14),
    /** The earnings calendar must have been fetched within this many days. */
    maxEarningsAgeDays: int(1, 7),
    /**
     * Possible day trades over the last 5 trading days: those made, plus each
     * symbol bought today, which an emergency sale could still turn into one.
     * The pattern-day-trader flag starts at 4, so 3 is the most allowed.
     */
    maxDayTrades: int(1, 3),
    /**
     * On the day of purchase a stop sells only when the loss from the purchase
     * price reaches this percent of the planned stop distance (200 = twice).
     * A smaller drop waits for the next trading day, so it isn't a day trade.
     */
    sameDayStopPct: int(150, 500),
  })
  .strict();

export const limitsSchema = limitsShape
  .refine((l) => l.maxSpreadBpsExtended <= l.maxSpreadBpsRegular, {
    message: "the spread limit outside regular hours can't be looser than in regular hours",
  })
  .refine((l) => l.autoMaxOrderCents <= l.maxOrderCents, {
    message: "auto-trading's order maximum can't be above the normal one",
  });

export type RiskLimits = z.infer<typeof limitsSchema>;

/** Starting values, agreed 2026-12-19 (ARCHITECTURE.md open question 9); the earnings and day-trade ones 2026-12-20; entryOrderMinutes 2026-12-22; maxThemeBps 2026-12-28. */
export const DEFAULT_LIMITS: RiskLimits = {
  riskPerTradeBps: 100,
  maxOrderCents: 10_000,
  maxPositionBps: 2_500,
  maxThemeBps: 5_000,
  maxSymbolsHeld: 3,
  maxDailyLossBps: 300,
  maxOrdersPer24h: 4,
  maxOrdersPer10m: 2,
  entryOrderMinutes: 10,
  collarBps: 100,
  maxQuoteAgeSeconds: 15,
  maxSpreadBpsRegular: 50,
  maxSpreadBpsExtended: 25,
  minRewardToRisk: 1.25,
  autoMaxOrderCents: 5_000,
  autoMaxEntriesPerDay: 1,
  earningsBlackoutDays: 7,
  maxEarningsAgeDays: 4,
  maxDayTrades: 2,
  sameDayStopPct: 200,
};

/**
 * Hard ceilings from .env, read once at startup. Nothing in the app can go
 * above them. When either is missing, the checklist blocks every entry.
 */
export interface Ceilings {
  maxOrderCents: number;
  maxDailyOrderCents: number;
}

export function ceilingsFrom(env: { DAWN_MAX_ORDER_USD?: number; DAWN_MAX_DAILY_ORDER_USD?: number }): Ceilings | null {
  if (env.DAWN_MAX_ORDER_USD === undefined || env.DAWN_MAX_DAILY_ORDER_USD === undefined) return null;
  return {
    maxOrderCents: Math.round(env.DAWN_MAX_ORDER_USD * 100),
    maxDailyOrderCents: Math.round(env.DAWN_MAX_DAILY_ORDER_USD * 100),
  };
}

export type ResolvedLimits = { ok: true; limits: RiskLimits } | { ok: false; problems: string[] };

/**
 * The limits in force: the defaults with any stored edits applied. A stored
 * edit that is unknown or out of range fails the whole set rather than
 * falling back to the defaults, since a default may be looser than the value
 * you chose; the checklist then blocks every entry until it's fixed.
 */
export function resolveLimits(overrides: unknown = {}): ResolvedLimits {
  const partial = limitsShape.partial().safeParse(overrides);
  if (!partial.success) return { ok: false, problems: partial.error.issues.map(issueText) };
  const merged = limitsSchema.safeParse({ ...DEFAULT_LIMITS, ...partial.data });
  if (!merged.success) return { ok: false, problems: merged.error.issues.map(issueText) };
  return { ok: true, limits: merged.data };
}

/** Order maximums after the .env ceiling: the lower of the two always wins. */
export function effectiveOrderMax(limits: RiskLimits, ceilings: Ceilings, auto: boolean): number {
  const own = auto ? limits.autoMaxOrderCents : limits.maxOrderCents;
  return Math.min(own, ceilings.maxOrderCents);
}

function issueText(issue: z.core.$ZodIssue): string {
  const where = issue.path.join(".");
  return where ? `${where}: ${issue.message}` : issue.message;
}
