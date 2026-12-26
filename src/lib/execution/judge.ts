import type { Order, PrismaClient } from "@/generated/prisma/client";
import { checkExit, severeStopCents, type ExitProposal, type ExitReason } from "@/lib/checklist/checklist";
import { dayTradeActivity } from "@/lib/checklist/day-trades";
import { cents, loadOrders } from "@/lib/checklist/dry-run";
import { timeIsUp } from "@/lib/checklist/hold-limit";
import type { ResolvedLimits } from "@/lib/checklist/limits";
import { etDate } from "@/lib/et-date";
import { ingestPortfolio, recordOrders } from "@/lib/ingest/ingest";
import { stopOnUnknownOrders } from "@/lib/kill-switch";
import { ratioText } from "@/lib/splits/ratio";
import { lookForSplit, saveSplit, type SplitSign } from "@/lib/splits/store";
import { freshSchema, type Fresh, type OrderBroker } from "./broker";
import type { OpenEntry } from "./entries";
import { MAX_READING_AGE_MS } from "./submit";
import { followOrders } from "./track";

// What a price means for shares Dawn holds, and the reading of the account that
// has to come right before any sale. The exit monitor (exits.ts) and the stops
// at the broker (stops.ts) share it, so they can't disagree.

/** How far under the bid a sale's limit goes, in hundredths of a percent, so a falling price still fills it. */
export const UNDER_BID_BPS = 10;

export type Quote = { last: number; bid: number | null; ask: number | null; ts: Date };

/**
 * The lowest price a sale accepts: just under the bid, but never further from
 * the last trade than the price collar allows, and never under the target when
 * it sells at the target. Without a bid it's the collar's low end.
 */
export function exitLimitCents(reason: ExitReason, quote: { lastCents: number; bidCents: number }, targetCents: number, collarBps: number): number {
  const low = Math.ceil((quote.lastCents * (10_000 - collarBps)) / 10_000);
  const high = Math.floor((quote.lastCents * (10_000 + collarBps)) / 10_000);
  const under = quote.bidCents > 0 ? quote.bidCents - Math.max(1, Math.round((quote.bidCents * UNDER_BID_BPS) / 10_000)) : low;
  const limit = Math.max(1, Math.min(Math.max(under, low), high));
  return reason === "target" ? Math.max(limit, targetCents) : limit;
}

export type Verdict =
  | { kind: "sell"; quantity: number; limitCents: number; reason: ExitReason }
  /** Neither level is reached, and there's time left. */
  | { kind: "watching" }
  /** It should be sold, but it waits on purpose: the day-of-purchase rule. */
  | { kind: "held"; rule: string; detail: string }
  /** The price or the position can't be used, so nobody knows. */
  | { kind: "stuck"; rule: string; detail: string };

/** What the exit checklist says about one position at this price. */
export function judge(open: OpenEntry, quote: Quote, held: number, tradable: boolean, boughtToday: boolean, limits: ResolvedLimits, now: Date): Verdict {
  const { entry, remaining, stopCents, targetCents } = open;
  const q = { lastCents: cents(quote.last), bidCents: cents(quote.bid ?? 0), askCents: cents(quote.ask ?? 0), at: quote.ts };
  // A level comes before the time limit, and checkExit confirms whichever it is.
  const reason = q.lastCents <= stopCents ? "stop" : q.lastCents < targetCents && timeIsUp(entry.startedAt, now) ? "time" : "target";
  const proposal: ExitProposal = {
    symbol: entry.symbol, quantity: Math.min(remaining, held), reason, stopCents, targetCents,
    limitCents: limits.ok ? exitLimitCents(reason, q, targetCents, limits.limits.collarBps) : 0,
  };
  // A severe loss is measured from the price you approved, not from the fill: a buy that filled cheaply on a falling
  // price can sit right at its stop, where any move would look severe and become a day trade.
  const state = { now, symbolTradable: tradable, heldQuantity: held, quote: q, exitOrderOpen: false, boughtAt: entry.startedAt, boughtToday, entryCents: open.limitCents };
  const result = checkExit(proposal, state, limits);
  if (result.ok) return { kind: "sell", quantity: result.order.quantity, limitCents: result.order.limitCents, reason };
  if (result.rule === "crossed") return { kind: "watching" };
  return { kind: result.rule === "sameDay" ? "held" : "stuck", rule: result.rule, detail: result.detail };
}

/**
 * Where a stop at the broker belongs today: at the stop you approved, or on a
 * day the stock was bought at the severe level, where judge() would sell too.
 * Null when the limits can't be read, or no price is low enough.
 */
export function stopLevelCents(open: OpenEntry, boughtToday: boolean, limits: ResolvedLimits): number | null {
  if (!limits.ok) return null;
  const level = boughtToday ? severeStopCents(open.limitCents, open.stopCents, limits.limits.sameDayStopPct) : open.stopCents;
  return level >= 1 ? level : null;
}

/** Whether selling this stock today would undo a purchase made today, by Dawn or by you. */
export async function boughtToday(db: PrismaClient, entry: Order, now: Date): Promise<boolean> {
  if (etDate(entry.startedAt) === etDate(now)) return true;
  return dayTradeActivity(await loadOrders(db, [{ priceObservedAt: now }]), now).boughtToday.includes(entry.symbol);
}

export type SaleReading =
  | { kind: "ready"; quote: Fresh["quote"]; tradeApprovals: boolean | undefined; tradable: boolean; held: number; sign: Exclude<SplitSign, { kind: "split" }>; readAt: Date }
  /** A split was found and saved. Everything has to be judged again on the new scale. */
  | { kind: "split" }
  | { kind: "no"; rule: string; detail: string };

/** Reads a stock's price and the account now, and rules out a stock split, which looks like a crash or a jump. */
export async function readForSale(db: PrismaClient, broker: OrderBroker, { entry }: OpenEntry, clock: () => Date): Promise<SaleReading> {
  const { id, symbol } = entry;
  const no = (rule: string, detail: string): SaleReading => ({ kind: "no", rule, detail });
  let fresh: Fresh;
  try {
    fresh = freshSchema.parse(await broker.fresh(symbol));
  } catch {
    return no("broker", "The broker couldn't be read, so the sale can't be checked.");
  }
  const { quote, portfolio } = fresh;
  if (quote.symbol !== symbol) return no("broker", "The broker answered with a different stock's price.");
  const readAt = clock();
  if (Math.abs(readAt.getTime() - portfolio.ts.getTime()) > MAX_READING_AGE_MS) return no("stale", "The broker's account reading isn't current.");
  await recordOrders(db, portfolio.orders, readAt);
  await stopOnUnknownOrders(db, readAt);
  const sign = await lookForSplit(db, symbol, { last: quote.last, closes: fresh.closes, positions: portfolio.positions, orders: portfolio.orders }, readAt);
  if (sign.kind === "split") {
    const saveIt = () => saveSplit(db, symbol, sign.ratio, sign.proof, sign.stored, readAt);
    let saved = await saveIt();
    if (!saved) {
      // A stop on the old scale was in the way, and is now marked to be cancelled.
      await followOrders(db, broker, clock);
      saved = await saveIt();
    }
    if (!saved) return no("split", `This stock split ${ratioText(sign.ratio)}, and Dawn couldn't update its numbers yet.`);
    // So Positions shows the new share count at once. A failure is recorded there, and the next refresh reads the account anyway.
    const none = async () => [];
    await ingestPortfolio(db, { now: readAt, provider: { name: broker.name, getDailyBars: none, getQuotes: none, drainCost: () => 0, getPortfolio: async () => ({ ...portfolio, ts: readAt }) } });
    return { kind: "split" };
  }
  // Shares that another buy's stop is holding aren't free to sell.
  const others = await db.order.findMany({ where: { symbol, type: "stop", finishedAt: null, entryId: { not: id } }, select: { quantity: true, filledQty: true } });
  const taken = others.reduce((sum, o) => sum + o.quantity - o.filledQty, 0);
  // Whole shares only, rounded down: never more than the account holds.
  const held = Math.max(0, Math.floor(portfolio.positions.filter((p) => p.symbol === symbol).reduce((sum, p) => sum + p.quantity, 0)) - taken);
  return { kind: "ready", quote, tradeApprovals: portfolio.tradeApprovals, tradable: fresh.tradable, held, sign, readAt };
}
