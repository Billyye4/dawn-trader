import { addDays, etDate, isEtDate } from "@/lib/et-date";
import type { DayTradeActivity } from "./day-trades";
import { HOLD_DAYS, timeIsUp } from "./hold-limit";
import type { ThemeMap } from "@/lib/stock-themes/changes";
import { stockThemeName } from "@/lib/stock-themes/list";
import { effectiveOrderMax, type Ceilings, type ResolvedLimits, type RiskLimits } from "./limits";

// The phase 5 checklist (ARCHITECTURE.md, "6. Checklist"): the only code that
// can approve an order. Pure functions. The caller fetches fresh state (quote,
// equity, positions, today's activity) and passes it in, along with the time,
// so the same inputs always give the same answer and every rule can be tested.
//
// The answer is an approved order or the first rule that failed, in the
// documented order. There is no override: a failed rule blocks the order.
// Nothing here places an order; src/lib/execution/ sends only what this
// approved.
//
// Money is integer cents and percentages basis points. Any input that isn't
// a whole, safe number of cents fails closed, as the "input" rule.

export type Session = "regular" | "extended" | "overnight" | "closed";

export interface Quote {
  lastCents: number;
  bidCents: number;
  askCents: number;
  at: Date;
}

export interface EntryProposal {
  symbol: string;
  limitCents: number;
  stopCents: number;
  targetCents: number;
  /**
   * The shares you approved, when an approved order is checked again just
   * before it's sent. The order is then for exactly that many or nothing: more
   * room in the account doesn't grow it, and less room blocks it.
   */
  approvedQuantity?: number;
}

export interface Holding {
  symbol: string;
  quantity: number;
  marketValueCents: number;
}

/**
 * What Dawn knows about a symbol's earnings reports: the window its latest
 * calendar fetch covered (ET dates, inclusive), when that was, and every
 * report date stored inside it. Null when the calendar was never fetched.
 */
export interface EarningsKnowledge {
  fetchedAt: Date;
  coveredFrom: string;
  coveredThrough: string;
  reportDates: readonly string[];
}

export interface EntryState {
  now: Date;
  killSwitch: boolean;
  session: Session;
  enabledSessions: { extended: boolean; overnight: boolean };
  /** The broker says this symbol trades in the current session. */
  symbolTradable: boolean;
  allowlist: readonly string[];
  /** Passed this run's screen and the backtest gate. */
  eligible: boolean;
  earnings: EarningsKnowledge | null;
  quote: Quote;
  equityCents: number;
  buyingPowerCents: number;
  reserveCents: number;
  holdings: readonly Holding[];
  /** Each stock's theme. One that isn't in it has none. */
  themes: ThemeMap;
  last24h: { orders: number; orderValueCents: number; realizedLossCents: number };
  ordersLast10m: number;
  approval: { expiresAt: Date } | null;
  autoTrading: { on: boolean; entriesToday: number };
  /** Day trades in the last 5 trading days and today's buys and sells (day-trades.ts). */
  dayTrades: DayTradeActivity;
  /** Symbols sold at a loss in the last 30 days, for the wash-sale warning. */
  soldAtLossLast30d: readonly string[];
}

export interface ApprovedEntry {
  symbol: string;
  side: "buy";
  quantity: number;
  limitCents: number;
  valueCents: number;
  /** Approved by auto-trading rather than by you. */
  auto: boolean;
}

export const ENTRY_RULES = [
  "input",
  "limits",
  "ceilings",
  "killSwitch",
  "session",
  "allowlist",
  "eligible",
  "earnings",
  "quote",
  "levels",
  "size",
  "orderValue",
  "concentration",
  "theme",
  "symbolsHeld",
  "dailyLimits",
  "dayTrades",
  "collar",
  "throttle",
  "approval",
] as const;
export type EntryRule = (typeof ENTRY_RULES)[number];

export type Warning = { kind: "washSale"; detail: string };

export type EntryResult =
  | { ok: true; order: ApprovedEntry; warnings: Warning[] }
  | { ok: false; rule: EntryRule; detail: string; warnings: Warning[] };

const fail = (rule: EntryRule, detail: string, warnings: Warning[] = []): EntryResult => ({ ok: false, rule, detail, warnings });
const whole = (...values: number[]) => values.every((v) => Number.isSafeInteger(v));
const share = (cents: number, bps: number) => Math.floor((cents * bps) / 10_000);
export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
/** "AMD", "AMD and NVDA", "AMD, MU and NVDA". */
const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2027-01-28" as "Jan 28, 2027". */
export const longDate = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}, ${date.slice(0, 4)}`;
const DAY_MS = 24 * 60 * 60 * 1000;

export function checkEntry(p: EntryProposal, s: EntryState, resolved: ResolvedLimits, ceilings: Ceilings | null): EntryResult {
  // 0. Inputs: whole cents and counts only; anything else fails closed.
  const money = [p.limitCents, p.stopCents, p.targetCents, s.quote.lastCents, s.quote.bidCents, s.quote.askCents,
    s.equityCents, s.buyingPowerCents, s.reserveCents, s.last24h.orderValueCents, s.last24h.realizedLossCents,
    ...s.holdings.map((h) => h.marketValueCents)];
  const counts = [s.last24h.orders, s.ordersLast10m, s.autoTrading.entriesToday, s.dayTrades.count, ...s.holdings.map((h) => h.quantity)];
  const e = s.earnings;
  const badEarnings = e !== null && (Number.isNaN(e.fetchedAt.getTime()) || ![e.coveredFrom, e.coveredThrough, ...e.reportDates].every(isEtDate));
  if (p.approvedQuantity !== undefined && (!whole(p.approvedQuantity) || p.approvedQuantity < 1)) return fail("input", "The approved number of shares isn't valid.");
  if (!whole(...money, ...counts) || [...money, ...counts].some((v) => v < 0) || Number.isNaN(s.now.getTime()) || Number.isNaN(s.quote.at.getTime()) || badEarnings) {
    return fail("input", "Some of the account or quote data isn't a valid amount, so nothing is approved.");
  }
  if (!resolved.ok) return fail("limits", `The stored risk limits aren't valid: ${resolved.problems.join("; ")}.`);
  const limits = resolved.limits;
  if (!ceilings || !whole(ceilings.maxOrderCents, ceilings.maxDailyOrderCents) || ceilings.maxOrderCents <= 0 || ceilings.maxDailyOrderCents <= 0) {
    return fail("ceilings", "The hard ceilings DAWN_MAX_ORDER_USD and DAWN_MAX_DAILY_ORDER_USD aren't set in .env, so no entry can be approved.");
  }

  // 1. Kill switch.
  if (s.killSwitch) return fail("killSwitch", "The kill switch is on.");

  // 2. A session you enabled, and the symbol trades in it.
  if (s.session === "closed") return fail("session", "The market is closed.");
  if (s.session !== "regular" && !s.enabledSessions[s.session]) {
    return fail("session", `Entries in the ${s.session} session are turned off in Settings.`);
  }
  if (!s.symbolTradable) return fail("session", `${p.symbol} can't be traded in this session.`);

  // 3. Allowlist.
  if (!s.allowlist.includes(p.symbol)) return fail("allowlist", `${p.symbol} isn't on the allowlist.`);

  const warnings: Warning[] = s.soldAtLossLast30d.includes(p.symbol)
    ? [{ kind: "washSale", detail: `${p.symbol} was sold at a loss in the last 30 days, so buying it now means that loss can't be deducted yet.` }]
    : [];

  // 4. Screen and backtest gate.
  if (!s.eligible) return fail("eligible", `${p.symbol} didn't pass this run's screen and backtest gate.`, warnings);

  // 5. No earnings report from today through the blackout window. Fails closed:
  // a missing, stale or too-short calendar blocks too, since "no report found"
  // only means something inside the window the calendar covered.
  const today = etDate(s.now);
  const windowEnd = addDays(today, limits.earningsBlackoutDays);
  if (!e) return fail("earnings", `Dawn has no earnings calendar for ${p.symbol} yet, so its next report date is unknown.`, warnings);
  const ageDays = (s.now.getTime() - e.fetchedAt.getTime()) / DAY_MS;
  if (ageDays > limits.maxEarningsAgeDays) {
    return fail("earnings", `The earnings calendar for ${p.symbol} was fetched ${Math.floor(ageDays)} days ago; the limit is ${limits.maxEarningsAgeDays}.`, warnings);
  }
  if (e.coveredFrom > today || e.coveredThrough < windowEnd) {
    return fail("earnings", `The earnings calendar covers ${longDate(e.coveredFrom)} to ${longDate(e.coveredThrough)}, not the whole window from ${longDate(today)} to ${longDate(windowEnd)}.`, warnings);
  }
  const report = e.reportDates.filter((d) => d >= today && d <= windowEnd).sort()[0];
  if (report) {
    const when = report === today ? "today" : `on ${longDate(report)}`;
    return fail("earnings", `${p.symbol} reports earnings ${when}, inside your ${limits.earningsBlackoutDays}-day window.`, warnings);
  }

  // 6. Fresh quote with a tight spread.
  const q = s.quote;
  const ageMs = s.now.getTime() - q.at.getTime();
  if (ageMs > limits.maxQuoteAgeSeconds * 1000) return fail("quote", `The quote is ${Math.round(ageMs / 1000)} seconds old; the limit is ${limits.maxQuoteAgeSeconds}.`, warnings);
  if (ageMs < -5_000) return fail("quote", "The quote's time is in the future, so it can't be trusted.", warnings);
  if (q.bidCents <= 0 || q.askCents < q.bidCents || q.lastCents <= 0) return fail("quote", "The quote isn't usable (no bid, or the ask is below the bid).", warnings);
  const maxSpread = s.session === "regular" ? limits.maxSpreadBpsRegular : limits.maxSpreadBpsExtended;
  const mid2 = q.bidCents + q.askCents; // twice the midpoint, to stay in whole numbers
  if ((q.askCents - q.bidCents) * 2 * 10_000 > maxSpread * mid2) {
    return fail("quote", `The bid-ask spread is wider than ${maxSpread / 100}% of the price.`, warnings);
  }

  // 7. Stop and target still make sense at this price.
  if (p.stopCents <= 0 || p.stopCents >= p.limitCents) return fail("levels", "The stop must be below the limit price.", warnings);
  if (q.lastCents <= p.stopCents) return fail("levels", "The price is already at or below the stop.", warnings);
  if (p.targetCents <= p.limitCents) return fail("levels", "The target must be above the limit price.", warnings);
  const riskPerShare = p.limitCents - p.stopCents;
  if (p.targetCents - p.limitCents < limits.minRewardToRisk * riskPerShare) {
    return fail("levels", `Reward-to-risk is ${((p.targetCents - p.limitCents) / riskPerShare).toFixed(2)}; the minimum is ${limits.minRewardToRisk}.`, warnings);
  }

  // 8. Size in whole shares from real equity; never fractional.
  // Your unexpired approval wins; only without one can auto-trading approve.
  const approved = s.approval !== null && s.approval.expiresAt.getTime() > s.now.getTime();
  const auto = !approved && s.autoTrading.on;
  const orderMax = effectiveOrderMax(limits, ceilings, auto);
  const riskBudget = share(s.equityCents, limits.riskPerTradeBps);
  const byRisk = Math.floor(riskBudget / riskPerShare);
  if (byRisk < 1) return fail("size", `1 share risks ${dollars(riskPerShare)}, more than your per-trade limit of ${dollars(riskBudget)}.`, warnings);
  const byValue = Math.floor(orderMax / p.limitCents);
  if (byValue < 1) return fail("size", `1 share costs ${dollars(p.limitCents)}, more than the per-order maximum of ${dollars(orderMax)}.`, warnings);
  const room = Math.min(byRisk, byValue);
  if (p.approvedQuantity !== undefined && room < p.approvedQuantity) {
    return fail("size", `The limits now allow ${room} ${room === 1 ? "share" : "shares"}, fewer than the ${p.approvedQuantity} you approved.`, warnings);
  }
  const quantity = p.approvedQuantity ?? room;
  const valueCents = quantity * p.limitCents;

  // 9. Order value: within the maximum, the cash above the reserve, and the 24-hour ceiling.
  if (valueCents > orderMax) return fail("orderValue", `The order is ${dollars(valueCents)}, over the per-order maximum of ${dollars(orderMax)}.`, warnings);
  const spendable = s.buyingPowerCents - s.reserveCents;
  if (valueCents > spendable) return fail("orderValue", `The order is ${dollars(valueCents)}, but only ${dollars(Math.max(0, spendable))} is above the cash reserve.`, warnings);
  if (s.last24h.orderValueCents + valueCents > ceilings.maxDailyOrderCents) {
    return fail("orderValue", `This would make ${dollars(s.last24h.orderValueCents + valueCents)} of orders in 24 hours, over the ceiling of ${dollars(ceilings.maxDailyOrderCents)}.`, warnings);
  }

  // 10. Concentration after the fill.
  const held = s.holdings.filter((h) => h.symbol === p.symbol && h.quantity > 0);
  const heldValue = held.reduce((sum, h) => sum + h.marketValueCents, 0);
  if (heldValue + valueCents > share(s.equityCents, limits.maxPositionBps)) {
    return fail("concentration", `${p.symbol} would be more than ${limits.maxPositionBps / 100}% of the account.`, warnings);
  }

  // 11. Stocks in one theme tend to fall together. A holding with no theme
  // counts toward every theme, since it could belong to any of them.
  const theme = s.themes.get(p.symbol);
  if (!theme) return fail("theme", `${p.symbol} has no stock theme yet, so Dawn can't tell what it moves with. Set one in Settings, under Stock themes.`, warnings);
  const alike = s.holdings.filter((h) => h.quantity > 0 && (s.themes.get(h.symbol) ?? theme) === theme);
  const themeValue = alike.reduce((sum, h) => sum + h.marketValueCents, valueCents);
  if (themeValue > share(s.equityCents, limits.maxThemeBps)) {
    const names = (known: boolean) => [...new Set(alike.map((h) => h.symbol))].filter((x) => s.themes.has(x) === known).sort();
    const [same, unknown] = [names(true), names(false)];
    // Rounded up, so it never reads as the limit itself.
    const percent = Math.ceil((themeValue * 10_000) / s.equityCents) / 100;
    return fail("theme", [
      `${stockThemeName(theme)} would be ${percent}% of the account, over your limit of ${limits.maxThemeBps / 100}%.`,
      same.length > 0 && `It already includes ${listed(same)}.`,
      unknown.length > 0 && `${listed(unknown)} ${unknown.length === 1 ? "has no theme, so it counts" : "have no theme, so they count"} toward every one.`,
    ].filter(Boolean).join(" "), warnings);
  }

  // 12. Distinct symbols held; adding to one already held uses no new slot.
  const symbols = new Set(s.holdings.filter((h) => h.quantity > 0).map((h) => h.symbol));
  if (!symbols.has(p.symbol) && symbols.size >= limits.maxSymbolsHeld) {
    return fail("symbolsHeld", `You already hold ${symbols.size} symbols; the limit is ${limits.maxSymbolsHeld}.`, warnings);
  }

  // 13. Orders and realized loss over the last 24 hours.
  if (s.last24h.orders >= limits.maxOrdersPer24h) return fail("dailyLimits", `${s.last24h.orders} orders in the last 24 hours; the limit is ${limits.maxOrdersPer24h}.`, warnings);
  if (s.last24h.realizedLossCents >= share(s.equityCents, limits.maxDailyLossBps)) {
    return fail("dailyLimits", `Realized losses in the last 24 hours reached the ${limits.maxDailyLossBps / 100}% limit.`, warnings);
  }

  // 14. Day trades. Buying a symbol bought or sold earlier today could make a
  // day trade. Otherwise each symbol bought today and not yet sold counts as a
  // possible day trade, since an emergency sale could still make it one, so a
  // bad day can't push the count past the budget.
  if (s.dayTrades.boughtToday.includes(p.symbol)) {
    return fail("dayTrades", `${p.symbol} was already bought today; buying it again could lead to a day trade.`, warnings);
  }
  if (s.dayTrades.soldToday.includes(p.symbol)) {
    return fail("dayTrades", `${p.symbol} was sold today; buying it back the same day could lead to a day trade.`, warnings);
  }
  const open = s.dayTrades.boughtToday.filter((symbol) => !s.dayTrades.soldToday.includes(symbol)).length;
  if (s.dayTrades.count + open + 1 > limits.maxDayTrades) {
    const made = `${s.dayTrades.count} day ${s.dayTrades.count === 1 ? "trade" : "trades"} in the last 5 trading days`;
    const pending = open > 0 ? ` and ${open} ${open === 1 ? "stock" : "stocks"} bought today` : "";
    return fail("dayTrades", `${made}${pending}; another buy could make ${s.dayTrades.count + open + 1}, over your budget of ${limits.maxDayTrades}.`, warnings);
  }

  // 15. Price collar against the last trade.
  if (!withinCollar(p.limitCents, q.lastCents, limits)) {
    return fail("collar", `The limit price is more than ${limits.collarBps / 100}% from the last trade.`, warnings);
  }

  // 16. Short-window throttle.
  if (s.ordersLast10m >= limits.maxOrdersPer10m) return fail("throttle", `${s.ordersLast10m} orders in the last 10 minutes; the limit is ${limits.maxOrdersPer10m}.`, warnings);

  // 17. Your approval, or auto-trading within its own limits.
  if (!approved) {
    if (!auto) return fail("approval", s.approval ? "Your approval has expired." : "Waiting for your approval.", warnings);
    if (s.autoTrading.entriesToday >= limits.autoMaxEntriesPerDay) {
      return fail("approval", `Auto-trading already made ${s.autoTrading.entriesToday} entries today; its limit is ${limits.autoMaxEntriesPerDay}.`, warnings);
    }
  }

  return { ok: true, order: { symbol: p.symbol, side: "buy", quantity, limitCents: p.limitCents, valueCents, auto }, warnings };
}

function withinCollar(limitCents: number, lastCents: number, limits: RiskLimits): boolean {
  return Math.abs(limitCents - lastCents) * 10_000 <= limits.collarBps * lastCents;
}

// ---- Exits ----

/** Why Dawn sells: the stop or target you approved, or trading day 20 with neither reached. */
export type ExitReason = "stop" | "target" | "time";

export interface ExitProposal {
  symbol: string;
  quantity: number;
  limitCents: number;
  reason: ExitReason;
  stopCents: number;
  targetCents: number;
}

export interface ExitState {
  now: Date;
  /** The broker says this symbol trades in the current session. Exits run in every session it allows. */
  symbolTradable: boolean;
  heldQuantity: number;
  quote: Quote;
  exitOrderOpen: boolean;
  /** When Dawn bought these shares, for the time limit. */
  boughtAt: Date;
  /** The symbol was bought today (ET), so selling it today would be a day trade. */
  boughtToday: boolean;
  /** The approved purchase price, for the same-day rule. Ignored unless bought today. */
  entryCents: number;
}

export const EXIT_RULES = ["input", "limits", "held", "quantity", "session", "quote", "crossed", "sameDay", "collar", "duplicate"] as const;
export type ExitRule = (typeof EXIT_RULES)[number];

export type ExitResult =
  | { ok: true; order: { symbol: string; side: "sell"; quantity: number; limitCents: number } }
  | { ok: false; rule: ExitRule; detail: string };

/**
 * On the day of purchase only a severe loss sells: `sameDayStopPct` of the
 * planned stop distance, below the approved price. A stop at or above that
 * price leaves no distance, so any loss counts as severe.
 */
export const severeStopCents = (entryCents: number, stopCents: number, sameDayStopPct: number): number =>
  entryCents - Math.floor((Math.max(0, entryCents - stopCents) * sameDayStopPct) / 100);

/**
 * Exits stay automatic and aren't stopped by the kill switch: they reduce
 * risk. They still need a held position, a fresh quote, and a limit price
 * inside the collar. The quote has to confirm the stop or target, and the date
 * the time limit. On the day of purchase they wait for the next trading day
 * unless the loss is severe, so an ordinary stop-out isn't a day trade.
 */
export function checkExit(p: ExitProposal, s: ExitState, resolved: ResolvedLimits): ExitResult {
  const no = (rule: ExitRule, detail: string): ExitResult => ({ ok: false, rule, detail });
  const q = s.quote;
  const nums = [p.quantity, p.limitCents, p.stopCents, p.targetCents, s.heldQuantity, q.lastCents, q.bidCents, q.askCents, s.entryCents];
  if (!whole(...nums) || nums.some((v) => v < 0) || Number.isNaN(s.now.getTime()) || Number.isNaN(q.at.getTime()) || (s.boughtToday && s.entryCents <= 0) || (p.reason === "time" && Number.isNaN(s.boughtAt.getTime()))) {
    return no("input", "Some of the position or quote data isn't a valid amount.");
  }
  if (!resolved.ok) return no("limits", `The stored risk limits aren't valid: ${resolved.problems.join("; ")}.`);
  const limits = resolved.limits;
  if (s.heldQuantity < 1) return no("held", `${p.symbol} isn't held.`);
  if (p.quantity < 1 || p.quantity > s.heldQuantity) return no("quantity", `Can't sell ${p.quantity} shares when ${s.heldQuantity} are held.`);
  if (!s.symbolTradable) return no("session", `${p.symbol} can't be traded in this session.`);
  const ageMs = s.now.getTime() - q.at.getTime();
  if (ageMs > limits.maxQuoteAgeSeconds * 1000 || ageMs < -5_000 || q.lastCents <= 0) return no("quote", "The quote is stale or unusable.");
  if (p.reason === "time" && !timeIsUp(s.boughtAt, s.now)) return no("crossed", `It isn't near the close of trading day ${HOLD_DAYS} yet.`);
  const crossed = p.reason === "time" || (p.reason === "stop" ? q.lastCents <= p.stopCents : q.lastCents >= p.targetCents);
  if (!crossed) return no("crossed", `The fresh quote doesn't confirm the ${p.reason} was crossed.`);
  if (s.boughtToday) {
    if (p.reason !== "stop") return no("sameDay", `${p.symbol} was bought today, so the ${p.reason === "target" ? "target" : `day ${HOLD_DAYS}`} sale waits for the next trading day to avoid a day trade.`);
    const severeCents = severeStopCents(s.entryCents, p.stopCents, limits.sameDayStopPct);
    if (q.lastCents > severeCents) {
      return no("sameDay", `${p.symbol} was bought today. The stop sells today only at ${dollars(severeCents)} or below (${limits.sameDayStopPct / 100}× the stop distance); otherwise it waits for the next trading day to avoid a day trade.`);
    }
  }
  if (p.limitCents <= 0 || !withinCollar(p.limitCents, q.lastCents, limits)) return no("collar", `The limit price is more than ${limits.collarBps / 100}% from the last trade.`);
  if (s.exitOrderOpen) return no("duplicate", `An exit order for ${p.symbol} is already open.`);
  return { ok: true, order: { symbol: p.symbol, side: "sell", quantity: p.quantity, limitCents: p.limitCents } };
}
