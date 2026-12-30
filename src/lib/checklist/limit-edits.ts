import { isTradingDay, nextTradingDay, OPEN_MINUTES } from "@/lib/market-calendar";
import { etParts, etToUtc } from "@/lib/worker/schedule";
import { DEFAULT_LIMITS, resolveLimits, type RiskLimits } from "./limits";

// Editing the risk limits (ARCHITECTURE.md, "Approvals and limits"): making a
// limit safer is immediate and needs no PIN; making it riskier needs the PIN
// and waits for the next regular-session open, so a riskier change never
// lands in the middle of a session. Pure functions: the store
// (limit-store.ts) reads and writes the change log, and the Settings page and
// its actions use these to show, check and plan an edit.

export type LimitKey = keyof RiskLimits;

export type Unit = "dollars" | "percent" | "multiple" | "ratio" | "count" | "days" | "minutes" | "seconds";

export const LIMIT_GROUPS = ["Per trade", "Per day", "Prices and quotes", "Earnings", "Day trades", "Auto-trading"] as const;
export type LimitGroup = (typeof LIMIT_GROUPS)[number];

export interface LimitMeta {
  label: string;
  help: string;
  group: LimitGroup;
  unit: Unit;
  /** Which way is riskier: "up" for most limits, "down" where a lower value lets more through. */
  riskier: "up" | "down";
  /** The allowed range in stored units, matching limits.ts (a test keeps them in step). */
  min: number;
  max: number;
}

export const LIMIT_META: Record<LimitKey, LimitMeta> = {
  riskPerTradeBps: { label: "Risk per trade", help: "The most one trade may lose if its stop is hit, as a share of the account.", group: "Per trade", unit: "percent", riskier: "up", min: 1, max: 500 },
  maxOrderCents: { label: "Largest order", help: "The most a single order may cost. The .env ceiling caps it too.", group: "Per trade", unit: "dollars", riskier: "up", min: 100, max: 100_000_000 },
  maxPositionBps: { label: "Largest position", help: "The most of the account one stock may be after a buy.", group: "Per trade", unit: "percent", riskier: "up", min: 100, max: 10_000 },
  maxThemeBps: { label: "Largest stock theme", help: "The most of the account that stocks of one theme may be together after a buy. The themes are in Stock themes, below.", group: "Per trade", unit: "percent", riskier: "up", min: 100, max: 10_000 },
  maxSymbolsHeld: { label: "Stocks held at once", help: "How many different stocks may be held. Buying more of one already held uses no new slot.", group: "Per trade", unit: "count", riskier: "up", min: 1, max: 50 },
  minRewardToRisk: { label: "Minimum reward-to-risk", help: "How far the target must be above the buy price, compared with the stop below it. Lower lets more trades through.", group: "Per trade", unit: "ratio", riskier: "down", min: 1, max: 10 },
  maxDailyLossBps: { label: "Loss limit per 24 hours", help: "No new buys once realized losses over the last 24 hours reach this share of the account.", group: "Per day", unit: "percent", riskier: "up", min: 1, max: 5_000 },
  maxOrdersPer24h: { label: "Orders per 24 hours", help: "The most orders in any 24 hours.", group: "Per day", unit: "count", riskier: "up", min: 1, max: 100 },
  maxOrdersPer10m: { label: "Orders per 10 minutes", help: "The most orders in any 10 minutes, on top of the 24-hour count.", group: "Per day", unit: "count", riskier: "up", min: 1, max: 20 },
  entryOrderMinutes: { label: "Unfilled buy stays open", help: "How long a buy order may wait to fill before Dawn cancels the rest. A late fill often means the price is falling.", group: "Prices and quotes", unit: "minutes", riskier: "up", min: 1, max: 60 },
  collarBps: { label: "Price collar", help: "How far an order's limit price may be from the last trade.", group: "Prices and quotes", unit: "percent", riskier: "up", min: 1, max: 1_000 },
  maxQuoteAgeSeconds: { label: "Quote age", help: "How old a quote may be when an order is checked.", group: "Prices and quotes", unit: "seconds", riskier: "up", min: 1, max: 300 },
  maxSpreadBpsRegular: { label: "Spread in regular hours", help: "The widest gap between bid and ask, as a share of the price.", group: "Prices and quotes", unit: "percent", riskier: "up", min: 1, max: 1_000 },
  maxSpreadBpsExtended: { label: "Spread outside regular hours", help: "The same, outside regular hours. It can't be looser than the regular-hours limit.", group: "Prices and quotes", unit: "percent", riskier: "up", min: 1, max: 1_000 },
  earningsBlackoutDays: { label: "Earnings blackout", help: "No new buys when the company reports earnings within this many days. Fewer days lets more trades through.", group: "Earnings", unit: "days", riskier: "down", min: 1, max: 14 },
  maxEarningsAgeDays: { label: "Earnings calendar age", help: "The earnings calendar may be at most this many days old.", group: "Earnings", unit: "days", riskier: "up", min: 1, max: 7 },
  maxDayTrades: { label: "Day-trade budget", help: "Possible day trades over 5 trading days, counting stocks bought today. The pattern-day-trader flag starts at 4.", group: "Day trades", unit: "count", riskier: "up", min: 1, max: 3 },
  sameDayStopPct: { label: "Severe drop on the day of purchase", help: "On the day of purchase a stop sells only after a drop this many times the stop distance; a smaller one waits a day.", group: "Day trades", unit: "multiple", riskier: "up", min: 150, max: 500 },
  autoMaxOrderCents: { label: "Auto-trading largest order", help: "The most an order auto-trading sends may cost. It can't be above the largest order.", group: "Auto-trading", unit: "dollars", riskier: "up", min: 100, max: 100_000_000 },
  autoMaxEntriesPerDay: { label: "Auto-trading buys per day", help: "The most buys auto-trading may make in a day.", group: "Auto-trading", unit: "count", riskier: "up", min: 1, max: 20 },
};

export const LIMIT_KEYS = Object.keys(LIMIT_META) as LimitKey[];
export const isLimitKey = (key: string): key is LimitKey => Object.hasOwn(LIMIT_META, key);

// ---- Units ----

/** Stored values for dollars, percent and multiples are whole numbers in hundredths. */
const SCALED: ReadonlySet<Unit> = new Set(["dollars", "percent", "multiple", "ratio"]);

/** "12.5" with up to two decimals as 1250; anything else is null. */
function parseHundredths(text: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

function hundredthsText(n: number): string {
  const whole = Math.floor(n / 100);
  const frac = n % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, "0").replace(/0$/, "")}`;
}

/** A stored value as you type it on the page: cents as dollars, basis points as percent. */
export function toDisplay(key: LimitKey, value: number): string {
  const unit = LIMIT_META[key].unit;
  if (unit === "ratio") return hundredthsText(Math.round(value * 100));
  return SCALED.has(unit) ? hundredthsText(value) : String(value);
}

/** What you typed, in stored units, or null when it isn't a number in that unit's form. */
export function fromDisplay(key: LimitKey, text: string): number | null {
  const unit = LIMIT_META[key].unit;
  if (SCALED.has(unit)) {
    const n = parseHundredths(text);
    if (n === null) return null;
    return unit === "ratio" ? n / 100 : n;
  }
  return /^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null;
}

/** A stored value for messages: "$100", "1%", "2×", "7 days". */
export function formatLimit(key: LimitKey, value: number): string {
  const unit = LIMIT_META[key].unit;
  const shown = toDisplay(key, value);
  switch (unit) {
    case "dollars": return `$${shown}`;
    case "percent": return `${shown}%`;
    case "multiple": return `${shown}×`;
    case "ratio": return `${shown} to 1`;
    case "days": return `${shown} ${value === 1 ? "day" : "days"}`;
    case "minutes": return `${shown} ${value === 1 ? "minute" : "minutes"}`;
    case "seconds": return `${shown} ${value === 1 ? "second" : "seconds"}`;
    default: return shown;
  }
}

/** True when the new value lets more through than the old one. */
export function isRiskier(key: LimitKey, oldValue: number, newValue: number): boolean {
  return LIMIT_META[key].riskier === "up" ? newValue > oldValue : newValue < oldValue;
}

// ---- When a riskier change takes effect ----

/** The next regular-session open: 9:30 AM ET on the next trading day, or this morning before 9:30 on one. */
export function nextRegularOpen(now: Date): Date {
  const { date, minutes } = etParts(now);
  const day = isTradingDay(date) && minutes < OPEN_MINUTES ? date : nextTradingDay(date);
  return etToUtc(day, OPEN_MINUTES);
}

const openFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
/** "Mon, Dec 21, 9:30 AM ET". */
export const formatEt = (d: Date) => `${openFormat.format(d)} ET`;

// ---- The change log ----

export interface LimitChangeRow {
  id: number;
  key: string;
  oldValue: number;
  newValue: number;
  riskier: boolean;
  requestedAt: Date;
  effectiveAt: Date;
  cancelledAt: Date | null;
}

const latestFirst = (a: LimitChangeRow, b: LimitChangeRow) => b.effectiveAt.getTime() - a.effectiveAt.getTime() || b.id - a.id;

/**
 * The stored edits in force at `now`: for each limit, the latest change that
 * has taken effect and wasn't cancelled. Unknown keys pass through, so
 * resolveLimits fails the whole set and the checklist blocks.
 */
export function effectiveOverrides(rows: readonly LimitChangeRow[], now: Date): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of [...rows].sort(latestFirst)) {
    if (r.cancelledAt || r.effectiveAt.getTime() > now.getTime() || r.key in out) continue;
    out[r.key] = r.newValue;
  }
  return out;
}

/** Changes waiting for the next open, the latest per limit. */
export function pendingChanges(rows: readonly LimitChangeRow[], now: Date): LimitChangeRow[] {
  const seen = new Set<string>();
  const out: LimitChangeRow[] = [];
  for (const r of [...rows].sort(latestFirst)) {
    if (r.cancelledAt || r.effectiveAt.getTime() <= now.getTime() || seen.has(r.key)) continue;
    seen.add(r.key);
    out.push(r);
  }
  return out;
}

/** Every limit's value in force at `now`, defaults filled in. */
export function currentValues(rows: readonly LimitChangeRow[], now: Date): RiskLimits {
  const values = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(effectiveOverrides(rows, now))) if (isLimitKey(key)) values[key] = value as never;
  return values;
}

// ---- Planning an edit ----

export interface PlannedChange {
  key: LimitKey;
  oldValue: number;
  newValue: number;
  riskier: boolean;
  effectiveAt: Date;
}

export type EditPlan =
  | { ok: true; changes: PlannedChange[]; cancel: number[]; needsPin: boolean; opensAt: Date }
  | { ok: false; problems: string[] };

/**
 * Turns submitted values into changes. A value equal to the one in force is
 * left alone, so a pending change to it stays (cancel it with its own button).
 * A new value for a limit with a pending change replaces that change. Safer
 * changes apply now; riskier ones at the next open, and need the PIN. The
 * whole set is checked as it would stand now and after the pending changes
 * apply, so no edit can leave a combination the rules don't allow.
 */
export function planEdit(rows: readonly LimitChangeRow[], submitted: Partial<Record<LimitKey, number>>, now: Date): EditPlan {
  const current = currentValues(rows, now);
  const pending = pendingChanges(rows, now);
  const opensAt = nextRegularOpen(now);
  const problems: string[] = [];
  const changes: PlannedChange[] = [];
  const cancel: number[] = [];
  for (const key of LIMIT_KEYS) {
    const value = submitted[key];
    if (value === undefined) continue;
    const meta = LIMIT_META[key];
    if (!Number.isFinite(value) || value < meta.min || value > meta.max || (meta.unit !== "ratio" && !Number.isInteger(value))) {
      problems.push(`${meta.label} must be from ${formatLimit(key, meta.min)} to ${formatLimit(key, meta.max)}.`);
      continue;
    }
    if (value === current[key]) continue;
    const riskier = isRiskier(key, current[key], value);
    changes.push({ key, oldValue: current[key], newValue: value, riskier, effectiveAt: riskier ? opensAt : now });
    const replaced = pending.find((p) => p.key === key);
    if (replaced) cancel.push(replaced.id);
  }
  if (problems.length > 0) return { ok: false, problems };

  const nowSet: Record<string, number> = { ...effectiveOverrides(rows, now) };
  for (const c of changes) if (!c.riskier) nowSet[c.key] = c.newValue;
  const laterSet: Record<string, number> = { ...nowSet };
  for (const p of pending) if (!cancel.includes(p.id)) laterSet[p.key] = p.newValue;
  for (const c of changes) if (c.riskier) laterSet[c.key] = c.newValue;
  // A problem that holds now is reported once; one that only appears once the
  // pending changes apply says when.
  const nowCheck = resolveLimits(nowSet);
  const laterCheck = resolveLimits(laterSet);
  const nowProblems = nowCheck.ok ? [] : nowCheck.problems;
  const laterProblems = laterCheck.ok ? [] : laterCheck.problems.filter((p) => !nowProblems.includes(p)).map((p) => `${p} from ${formatEt(opensAt)}`);
  for (const p of [...nowProblems, ...laterProblems]) problems.push(`${p.charAt(0).toUpperCase()}${p.slice(1)}.`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, changes, cancel, needsPin: changes.some((c) => c.riskier), opensAt };
}

/**
 * Checks that cancelling a pending change leaves a valid set at the open.
 * Cancelling is the safer direction, so it needs no PIN, but two raises made
 * together can depend on each other (the auto-trading maximum can't be above
 * the normal one), so cancelling only one of them could break the rules.
 */
export function planCancel(rows: readonly LimitChangeRow[], id: number, now: Date): { ok: true } | { ok: false; problems: string[] } {
  const pending = pendingChanges(rows, now);
  if (!pending.some((p) => p.id === id)) return { ok: false, problems: ["That change isn't pending any more."] };
  const laterSet: Record<string, number> = { ...effectiveOverrides(rows, now) };
  for (const p of pending) if (p.id !== id) laterSet[p.key] = p.newValue;
  const check = resolveLimits(laterSet);
  if (check.ok) return { ok: true };
  return { ok: false, problems: check.problems.map((p) => `Cancelling only this one would leave a set the rules don't allow: ${p}. Change the related limit too.`) };
}
