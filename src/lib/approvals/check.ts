import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { policyOf } from "@/lib/agent/policy";
import { checkEntry, type EntryRule, type EntryState, type Warning } from "@/lib/checklist/checklist";
import { dayTradeActivity } from "@/lib/checklist/day-trades";
import { cents, loadEarnings, loadOrders, marksFor, SUGGESTED_CEILINGS, wholeShares, type RuleMark } from "@/lib/checklist/dry-run";
import { loadLimits } from "@/lib/checklist/limit-store";
import { ceilingsFrom, type Ceilings, type ResolvedLimits } from "@/lib/checklist/limits";
import { isDemoDatabase } from "@/lib/env";
import { etDate } from "@/lib/et-date";
import { ownOrders, ownSales } from "@/lib/execution/activity";
import { readKillSwitch } from "@/lib/kill-switch";
import { getReserve } from "@/lib/reserve";
import { OLD_SCALE, splitAfter } from "@/lib/splits/store";
import { loadThemes } from "@/lib/stock-themes/store";
import { etToUtc } from "@/lib/worker/schedule";

// Whether a suggestion could be approved right now, and the exact order if so.
// This is the real checklist against your account as Dawn last read it, not
// the dry run: real limits, real .env ceilings, the real kill switch, and
// orders you've already approved counted as if they were placed.
//
// Three things can only be known when an order is sent, so they wait for that
// step, which runs the whole checklist again: a price seconds old, regular
// hours, and your approval itself. Until then the stored price and account
// must be recent.

export type Client = PrismaClient | Prisma.TransactionClient;

/** The worker refreshes at least hourly while Robinhood is open, so older than this means refreshes are failing. */
export const MAX_DATA_AGE_MS = 75 * 60_000;

export const DEFERRED_RULES: ReadonlySet<EntryRule> = new Set(["session", "approval"]);

export interface ExactOrder {
  symbol: string;
  quantity: number;
  limitCents: number;
  valueCents: number;
  stopCents: number;
  targetCents: number;
  /** Dollars lost if the stop is hit, in cents. */
  riskCents: number;
  equityShareBps: number;
}

export type ApprovalCheck =
  | { ok: true; order: ExactOrder; warnings: Warning[]; marks: RuleMark[] }
  | { ok: false; rule: string; detail: string; warnings: Warning[]; marks: RuleMark[] };

/** An approval that could still be sent, as store.ts lists them. */
export interface OpenApproval {
  suggestionId: number;
  symbol: string;
  quantity: number;
  limitCents: number;
}

export interface Pick {
  id: number;
  source: string;
  symbol: string;
  stop: number;
  target: number;
  createdAt: Date;
  run: { screenRunId: number | null; candidatePolicy: string };
}

/** Only the agent's own picks from a gated run can ever become an order. */
export const isApprovable = (pick: Pick): boolean => pick.source === "agent" && policyOf(pick.run.candidatePolicy) === "gated";
/** Research-mode picks take a practice answer instead. */
export const isPractice = (pick: Pick): boolean => pick.source === "agent" && policyOf(pick.run.candidatePolicy) !== "gated";

/** The .env ceilings. Only a demo database, which nothing can trade from, falls back to the suggested ones. */
export function approvalCeilings(env: { DATABASE_URL: string; DAWN_MAX_ORDER_USD?: number; DAWN_MAX_DAILY_ORDER_USD?: number }): Ceilings | null {
  return ceilingsFrom(env) ?? (isDemoDatabase(env.DATABASE_URL) ? SUGGESTED_CEILINGS : null);
}

/** What only the moment of sending can tell. */
type Moment = { session: EntryState["session"]; symbolTradable: boolean; approval: EntryState["approval"] };

/** A price and an account reading, either stored or fetched just now. */
export interface Reading {
  quote: { last: number; bid: number | null; ask: number | null; at: Date };
  account: { at: Date; accountValue: number; buyingPower: number; positions: readonly { symbol: string; quantity: number; marketValue: number }[] };
}

/**
 * What the checklist needs to know about one pick: the reading, plus the
 * limits, stock themes, calendar, screen and orders Dawn has stored. `others` are orders
 * you've approved that haven't been sent, counted as if they had been.
 */
export async function entryFacts(
  db: Client, pick: Pick, others: readonly OpenApproval[], reading: Reading, now: Date,
  moment: Moment,
): Promise<{ state: EntryState; limits: ResolvedLimits; unfinished: string[] }> {
  const dayStart = etToUtc(etDate(now), 0);
  const [screen, watched, reserve, earnings, orders, limits, themes, stopped, own, sold] = await Promise.all([
    pick.run.screenRunId === null ? null
      : db.screenResult.findUnique({ where: { screenRunId_symbol: { screenRunId: pick.run.screenRunId, symbol: pick.symbol } }, select: { eligible: true } }),
    db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } }),
    getReserve(db),
    loadEarnings(db, [pick.symbol]),
    loadOrders(db, [{ priceObservedAt: now }]),
    loadLimits(db, now),
    loadThemes(db, now),
    readKillSwitch(db),
    ownOrders(db, now, reading.account.at, dayStart, pick.id),
    ownSales(db, now, dayStart),
  ]);
  const { quote, account } = reading;
  const waiting = others.map((o) => ({ symbol: o.symbol, quantity: o.quantity, valueCents: o.quantity * o.limitCents }));
  const total = (rows: readonly { valueCents: number }[]) => rows.reduce((sum, r) => sum + r.valueCents, 0);
  const uncounted = [...waiting, ...own.uncounted];
  const activity = dayTradeActivity(orders, now);
  return {
    limits,
    unfinished: own.unfinished,
    state: {
      now,
      killSwitch: stopped.on,
      ...moment,
      enabledSessions: { extended: false, overnight: false },
      allowlist: watched.map((w) => w.symbol),
      eligible: screen?.eligible === true,
      earnings: earnings.get(pick.symbol) ?? null,
      quote: { lastCents: cents(quote.last), bidCents: cents(quote.bid ?? 0), askCents: cents(quote.ask ?? 0), at: quote.at },
      equityCents: cents(account.accountValue),
      // Never below zero, which would read as bad data instead of "not enough cash".
      buyingPowerCents: Math.max(0, cents(account.buyingPower) - total(uncounted)),
      reserveCents: reserve.amountCents,
      holdings: [
        ...account.positions.map((p) => ({ symbol: p.symbol, quantity: wholeShares(p.quantity), marketValueCents: cents(p.marketValue) })),
        ...uncounted.map((o) => ({ symbol: o.symbol, quantity: o.quantity, marketValueCents: o.valueCents })),
      ],
      themes,
      last24h: { orders: others.length + own.last24h, orderValueCents: total(waiting) + own.value24hCents, realizedLossCents: sold.lost24hCents },
      ordersLast10m: own.last10m,
      autoTrading: { on: false, entriesToday: 0 },
      dayTrades: { ...activity, boughtToday: [...new Set([...activity.boughtToday, ...waiting.map((o) => o.symbol), ...own.boughtSince])],
        soldToday: [...new Set([...activity.soldToday, ...sold.soldSince])] },
      soldAtLossLast30d: sold.soldAtLoss30d,
    },
  };
}

export async function checkApproval(db: Client, pick: Pick, open: readonly OpenApproval[], ceilings: Ceilings | null, now: Date): Promise<ApprovalCheck> {
  const no = (rule: string, detail: string): ApprovalCheck => ({ ok: false, rule, detail, warnings: [], marks: [] });
  if (!isApprovable(pick)) return no("research", "Only the agent's picks that passed the backtest gate can be approved.");
  const others = open.filter((o) => o.suggestionId !== pick.id);
  if (others.some((o) => o.symbol === pick.symbol)) return no("openApproval", `You already approved an order for ${pick.symbol}. Withdraw it first.`);

  if (await splitAfter(db, pick.symbol, pick.createdAt)) return no("split", OLD_SCALE);

  const [quote, snapshot, stopped] = await Promise.all([
    db.quote.findFirst({ where: { symbol: pick.symbol, ts: { lte: now } }, orderBy: { ts: "desc" } }),
    db.portfolioSnapshot.findFirst({ where: { ts: { lte: now } }, orderBy: { ts: "desc" }, include: { positions: true } }),
    readKillSwitch(db),
  ]);
  if (stopped.on) return no("killSwitch", "The kill switch is on.");
  const recent = (at: Date) => now.getTime() - at.getTime() <= MAX_DATA_AGE_MS;
  if (!quote || !recent(quote.ts)) return no("stale", `Dawn has no ${pick.symbol} price from the last 75 minutes. It can be approved after the next refresh.`);
  if (!snapshot || !recent(snapshot.ts)) return no("stale", "Dawn hasn't read your account in the last 75 minutes. It can be approved after the next refresh.");

  const { state, limits, unfinished } = await entryFacts(
    db, pick, others, { quote: { ...quote, at: now }, account: { ...snapshot, at: snapshot.ts } }, now, // the price's age is checked above
    // The sending step waits for regular hours, and for your approval.
    { session: "regular", symbolTradable: true, approval: { expiresAt: new Date(now.getTime() + 60_000) } },
  );
  if (unfinished.includes(pick.symbol)) return no("openOrder", `An order for ${pick.symbol} hasn't finished yet.`);
  // The sending step also spaces orders out, so this rule can wait for it.
  state.ordersLast10m = 0;
  const proposal = { symbol: pick.symbol, limitCents: state.quote.askCents || state.quote.lastCents, stopCents: cents(pick.stop), targetCents: cents(pick.target) };
  const result = checkEntry(proposal, state, limits, ceilings);
  const marks = marksFor(result, DEFERRED_RULES);
  if (!result.ok) return { ok: false, rule: result.rule, detail: result.detail, warnings: result.warnings, marks };
  const { quantity, limitCents, valueCents } = result.order;
  return {
    ok: true, warnings: result.warnings, marks,
    order: {
      symbol: pick.symbol, quantity, limitCents, valueCents, stopCents: proposal.stopCents, targetCents: proposal.targetCents,
      riskCents: quantity * (limitCents - proposal.stopCents), equityShareBps: Math.round((valueCents * 10_000) / state.equityCents),
    },
  };
}
