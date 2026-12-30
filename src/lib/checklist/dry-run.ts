import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { etDate } from "@/lib/et-date";
import { getReserve } from "@/lib/reserve";
import type { ThemeMap } from "@/lib/stock-themes/changes";
import { checkEntry, dollars, ENTRY_RULES, type EarningsKnowledge, type EntryResult, type EntryRule, type EntryState } from "./checklist";
import { DAY_TRADE_WEEKDAYS, dayTradeActivity, type OrderRow } from "./day-trades";
import type { Ceilings, ResolvedLimits } from "./limits";

// The checklist as a dry run on each agent suggestion, for the inbox: what it
// would decide against your account at the moment the suggestion was made.
// Nothing is stored and nothing is sent. It runs when the page loads, with the
// limits and stock themes in force now, so editing one rechecks every past
// suggestion.
//
// Four things only exist when an order is about to be sent, so the dry run
// assumes them and the page says so: a fresh quote (it checks as of the
// quote's own time), regular hours, your approval, and the kill switch off.
// Everything else is checked for real. The earnings rule uses the calendar as
// fetched now, so a report date announced after the suggestion still counts.
// The day-trade rule counts the order history as it stood at the quote's time.

export const ASSUMED_RULES: ReadonlySet<EntryRule> = new Set(["killSwitch", "session", "approval"]);

/** Suggested ceilings, used by the dry run while .env sets none (ARCHITECTURE.md open question 9). */
export const SUGGESTED_CEILINGS: Ceilings = { maxOrderCents: 10_000, maxDailyOrderCents: 30_000 };

/** The 17 documented rules, as the inbox names them. */
export const RULE_LABELS: Partial<Record<EntryRule, string>> = {
  killSwitch: "Kill switch",
  session: "Trading session",
  allowlist: "Allowlist (your watchlist)",
  eligible: "Screen and backtest gate",
  earnings: "Earnings date",
  quote: "Quote and spread",
  levels: "Stop, target and reward-to-risk",
  size: "Size within risk per trade",
  orderValue: "Order value, cash reserve and 24-hour ceiling",
  concentration: "Share of the account in one symbol",
  theme: "Share of the account in one theme",
  symbolsHeld: "Number of symbols held",
  dailyLimits: "Orders and losses in 24 hours",
  dayTrades: "Day trades",
  collar: "Price collar",
  throttle: "Orders in 10 minutes",
  approval: "Your approval",
};
const SHOWN_RULES = ENTRY_RULES.filter((r) => r in RULE_LABELS);

export type Mark = "passed" | "assumed" | "failed" | "not reached";

export interface DryRunRows {
  suggestion: { symbol: string; stop: number; target: number; priceObservedAt: Date };
  quote: { last: number; bid: number | null; ask: number | null; ts: Date } | null;
  snapshot: { accountValue: number; buyingPower: number; positions: { symbol: string; quantity: number; marketValue: number }[] } | null;
  /** The suggestion's screen row said eligible; null when there's no row. */
  eligible: boolean | null;
  watchlist: readonly string[];
  /** Each stock's theme as it is now, like the limits. */
  themes: ThemeMap;
  reserveCents: number;
  /** The symbol's stored earnings calendar; null when it was never fetched. */
  earnings: EarningsKnowledge | null;
  /** The account's order history; orders after the quote's time are ignored. */
  orders: readonly OrderRow[];
}

export type DryRun =
  | { kind: "unavailable"; reason: string }
  | {
      kind: "checked";
      result: EntryResult;
      marks: RuleMark[];
      /** Dollars lost if the stop is hit, and the order's share of equity, for an approved order. */
      riskCents: number | null;
      equityShareBps: number | null;
      ceilings: "env" | "suggested";
    };

export const cents = (dollarAmount: number) => Math.round(dollarAmount * 100);

/** Robinhood can report fractional shares; the checklist counts whole ones, so any holding counts as at least 1. */
export const wholeShares = (quantity: number) => (quantity > 0 ? Math.max(1, Math.floor(quantity)) : 0);

export interface RuleMark {
  rule: EntryRule;
  label: string;
  mark: Mark;
}

/**
 * One mark per rule. Rules before the failed one passed (or were assumed);
 * later ones weren't reached. A failure before rule 1 (bad input, limits or
 * ceilings) reaches none of them.
 */
export function marksFor(result: EntryResult, assumed: ReadonlySet<EntryRule>): RuleMark[] {
  const failedAt = result.ok ? SHOWN_RULES.length : SHOWN_RULES.indexOf(result.rule);
  const markFor = (rule: EntryRule, i: number): Mark =>
    failedAt === -1 || i > failedAt ? "not reached" : i === failedAt ? "failed" : assumed.has(rule) ? "assumed" : "passed";
  return SHOWN_RULES.map((rule, i) => ({ rule, label: RULE_LABELS[rule]!, mark: markFor(rule, i) }));
}

export function dryRunEntry(rows: DryRunRows, limits: ResolvedLimits, envCeilings: Ceilings | null): DryRun {
  const { suggestion: s, quote: q, snapshot } = rows;
  if (!snapshot) return { kind: "unavailable", reason: "No account snapshot from before this suggestion, so there's nothing to size against." };
  if (!q) return { kind: "unavailable", reason: "No quote from the hour before this suggestion." };
  const askCents = q.ask !== null && q.ask > 0 ? cents(q.ask) : 0;
  const state: EntryState = {
    now: q.ts, // a fresh quote is assumed: the check runs as of the quote's own time
    killSwitch: false,
    session: "regular",
    enabledSessions: { extended: false, overnight: false },
    symbolTradable: true,
    allowlist: rows.watchlist,
    eligible: rows.eligible === true,
    earnings: rows.earnings,
    quote: { lastCents: cents(q.last), bidCents: q.bid === null ? 0 : cents(q.bid), askCents, at: q.ts },
    equityCents: cents(snapshot.accountValue),
    buyingPowerCents: cents(snapshot.buyingPower),
    reserveCents: rows.reserveCents,
    holdings: snapshot.positions.map((p) => ({ symbol: p.symbol, quantity: wholeShares(p.quantity), marketValueCents: cents(p.marketValue) })),
    themes: rows.themes,
    last24h: { orders: 0, orderValueCents: 0, realizedLossCents: 0 }, // Dawn has placed no orders yet
    ordersLast10m: 0,
    approval: { expiresAt: new Date(q.ts.getTime() + 60_000) },
    autoTrading: { on: false, entriesToday: 0 },
    dayTrades: dayTradeActivity(rows.orders, q.ts),
    soldAtLossLast30d: [],
  };
  const proposal = { symbol: s.symbol, limitCents: askCents || cents(q.last), stopCents: cents(s.stop), targetCents: cents(s.target) };
  const result = checkEntry(proposal, state, limits, envCeilings ?? SUGGESTED_CEILINGS);
  const marks = marksFor(result, ASSUMED_RULES);
  const riskCents = result.ok ? result.order.quantity * (proposal.limitCents - proposal.stopCents) : null;
  const equityShareBps = result.ok && state.equityCents > 0 ? Math.round((result.order.valueCents * 10_000) / state.equityCents) : null;
  return { kind: "checked", result, marks, riskCents, equityShareBps, ceilings: envCeilings ? "env" : "suggested" };
}

export interface DryRunSummary {
  total: number;
  passed: number;
  unavailable: number;
  /** Blocking rules, most common first. */
  blocks: { rule: EntryRule; label: string; count: number }[];
}

export function summarize(runs: readonly DryRun[]): DryRunSummary {
  const counts = new Map<EntryRule, number>();
  let passed = 0;
  let unavailable = 0;
  for (const r of runs) {
    if (r.kind === "unavailable") unavailable++;
    else if (r.result.ok) passed++;
    else counts.set(r.result.rule, (counts.get(r.result.rule) ?? 0) + 1);
  }
  const blocks = [...counts]
    .map(([rule, count]) => ({ rule, label: RULE_LABELS[rule] ?? rule, count }))
    .sort((a, b) => b.count - a.count || ENTRY_RULES.indexOf(a.rule) - ENTRY_RULES.indexOf(b.rule));
  return { total: runs.length, passed, unavailable, blocks };
}

/** One line for an approved dry run, e.g. "Would pass: 3 shares at $20.01 ($60.03)". */
export function approvedLine(r: Extract<DryRun, { kind: "checked" }>): string | null {
  if (!r.result.ok) return null;
  const o = r.result.order;
  return `Would pass: ${o.quantity} ${o.quantity === 1 ? "share" : "shares"} at ${dollars(o.limitCents)} (${dollars(o.valueCents)})`;
}

type Client = PrismaClient | Prisma.TransactionClient;
type SuggestionRow = { id: number; symbol: string; stop: number; target: number; priceObservedAt: Date; createdAt: Date; run: { screenRunId: number | null } };

/** Loads each suggestion's rows: the last snapshot before it, the quote it saw, and its screen result. */
export async function loadDryRuns(db: PrismaClient, suggestions: readonly SuggestionRow[], limits: ResolvedLimits, themes: ThemeMap, envCeilings: Ceilings | null): Promise<Map<number, DryRun>> {
  const [watched, reserve] = await Promise.all([
    db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } }),
    getReserve(db),
  ]);
  const watchlist = watched.map((w) => w.symbol);
  const earnings = await loadEarnings(db, [...new Set(suggestions.map((s) => s.symbol))]);
  const orders = await loadOrders(db, suggestions);
  const out = new Map<number, DryRun>();
  for (const s of suggestions) {
    const [quote, snapshot, screen] = await Promise.all([
      db.quote.findFirst({
        where: { symbol: s.symbol, ts: { gte: new Date(s.priceObservedAt.getTime() - 60 * 60_000), lte: s.priceObservedAt } },
        orderBy: { ts: "desc" },
      }),
      db.portfolioSnapshot.findFirst({ where: { ts: { lte: s.createdAt } }, orderBy: { ts: "desc" }, include: { positions: true } }),
      s.run.screenRunId === null ? null
        : db.screenResult.findUnique({ where: { screenRunId_symbol: { screenRunId: s.run.screenRunId, symbol: s.symbol } }, select: { eligible: true } }),
    ]);
    out.set(s.id, dryRunEntry({ suggestion: s, quote, snapshot, eligible: screen?.eligible ?? null, watchlist, themes, reserveCents: reserve.amountCents, earnings: earnings.get(s.symbol) ?? null, orders }, limits, envCeilings));
  }
  return out;
}

/** Each symbol's stored earnings calendar: its latest coverage and the report dates inside it. */
export async function loadEarnings(db: Client, symbols: readonly string[]): Promise<Map<string, EarningsKnowledge>> {
  const [coverage, events] = await Promise.all([
    db.earningsCoverage.findMany({ where: { symbol: { in: [...symbols] } } }),
    db.earningsEvent.findMany({ where: { symbol: { in: [...symbols] } }, select: { symbol: true, reportDate: true } }),
  ]);
  const out = new Map<string, EarningsKnowledge>();
  for (const c of coverage) {
    const reportDates = events
      .filter((e) => e.symbol === c.symbol && e.reportDate >= c.fromDate && e.reportDate <= c.throughDate)
      .map((e) => e.reportDate);
    out.set(c.symbol, { fetchedAt: c.fetchedAt, coveredFrom: c.fromDate, coveredThrough: c.throughDate, reportDates });
  }
  return out;
}

/**
 * The order history the day-trade rule needs: from the window before the
 * earliest suggestion on. Seven weekdays never span more than 11 calendar days.
 *
 * A stop Dawn left at the broker is a sale only once it sells, which can be
 * weeks after it was placed. It then counts on both days: Dawn may only have
 * noticed the next morning, and counting too many day trades is the safe side.
 */
export async function loadOrders(db: Client, suggestions: readonly { priceObservedAt: Date }[]): Promise<OrderRow[]> {
  if (suggestions.length === 0) return [];
  const earliest = Math.min(...suggestions.map((s) => s.priceObservedAt.getTime()));
  const lookbackDays = Math.ceil((DAY_TRADE_WEEKDAYS * 7) / 5) + 2;
  const from = new Date(earliest - lookbackDays * 24 * 60 * 60_000);
  const [orders, stops] = await Promise.all([
    db.brokerOrder.findMany({ where: { createdAt: { gte: from } }, select: { brokerId: true, symbol: true, side: true, state: true, createdAt: true } }),
    db.order.findMany({
      where: { type: "stop", brokerId: { not: null }, OR: [{ startedAt: { gte: from } }, { finishedAt: { gte: from } }, { finishedAt: null }] },
      select: { brokerId: true, symbol: true, filledQty: true, finishedAt: true, lastLookAt: true, startedAt: true },
    }),
  ]);
  const unsold = new Set(stops.filter((s) => s.filledQty === 0).map((s) => s.brokerId));
  const rows = orders.filter((o) => !unsold.has(o.brokerId)).map(({ symbol, side, state, createdAt }) => ({ symbol, side, state, createdAt }));
  for (const s of stops) {
    const soldAt = s.finishedAt ?? s.lastLookAt ?? s.startedAt;
    if (s.filledQty > 0 && soldAt >= from && etDate(soldAt) !== etDate(s.startedAt)) rows.push({ symbol: s.symbol, side: "sell", state: "filled", createdAt: soldAt });
  }
  return rows;
}
