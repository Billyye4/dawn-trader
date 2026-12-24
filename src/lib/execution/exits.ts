import type { Order, Prisma, PrismaClient } from "@/generated/prisma/client";
import { latestSwitchId } from "@/lib/approvals/store";
import { checkExit, type ExitProposal, type ExitReason } from "@/lib/checklist/checklist";
import { dayTradeActivity } from "@/lib/checklist/day-trades";
import { cents, loadOrders } from "@/lib/checklist/dry-run";
import { timeIsUp } from "@/lib/checklist/hold-limit";
import { loadLimits } from "@/lib/checklist/limit-store";
import type { ResolvedLimits } from "@/lib/checklist/limits";
import { etDate } from "@/lib/et-date";
import { ingestPortfolio, recordOrders } from "@/lib/ingest/ingest";
import { readKillSwitch, stopOnUnknownOrders, turnOn } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { ratioText } from "@/lib/splits/ratio";
import { lookForSplit, saveSplit } from "@/lib/splits/store";
import { etToUtc } from "@/lib/worker/schedule";
import { freshSchema, lookSchema, type Fresh, type Look, type OrderBroker, type OrderToSend } from "./broker";
import { openEntries, type OpenEntry } from "./entries";
import { checkPreview, Gone, MAX_READING_AGE_MS, MAX_SEND_MS, placeOnce, retryWaitMs, writeDown, type PlaceOutcome } from "./submit";

// The exit monitor (ARCHITECTURE.md, "8. Exit monitor"). For every stock Dawn
// bought, it compares the price with the stop and target you approved and sells
// when one is reached, or near the close of trading day 20 when neither was
// (hold-limit.ts). It needs no approval, and the kill switch doesn't stop
// it, because selling lowers risk. Only "Halt everything" does.
//
// A sale goes out once, like a buy. One that hasn't filled after a minute is
// cancelled by track.ts. Only when that's confirmed does the next pass send
// another, for the shares that are left, at the price then.
//
// A stock split looks like a crash or a jump, so right before a sale Dawn looks
// for one (src/lib/splits/). If it finds one it saves it instead of selling, and
// the next pass judges the price with the stop and target on the new scale.

/** How often prices are read while nothing has to be sold. */
export const EXIT_EVERY_MS = 60_000;
/** How long one sale may stay open before it's cancelled and priced again. */
export const EXIT_ORDER_MS = 60_000;
/** How far under the bid a sale's limit goes, in hundredths of a percent, so a falling price still fills it. */
export const UNDER_BID_BPS = 10;

/** How long Dawn waits before asking again about shares the account didn't show, or a price that may be a split. */
export const NOT_HELD_WAIT_MS = 5 * 60_000;

/** Which sales go out first when several are due. */
const URGENCY: readonly ExitReason[] = ["stop", "time", "target"];

export interface ExitOptions {
  clock: () => Date;
  /** Sell outside regular hours too. For the demo only. */
  anyTime?: boolean;
}

/** When prices were last read for this. In memory: a restart just reads them again. */
export interface ExitTimer {
  at: number | null;
}

export type Exited = { entryId: number; outcome: PlaceOutcome | "waiting" | "gone" | "split"; rule?: string };

type Quote = { last: number; bid: number | null; ask: number | null; ts: Date };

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

type Verdict =
  | { kind: "sell"; quantity: number; limitCents: number; reason: ExitReason }
  /** Neither level is reached, and there's time left. */
  | { kind: "watching" }
  /** It should be sold, but it waits on purpose: the day-of-purchase rule. */
  | { kind: "held"; rule: string; detail: string }
  /** The price or the position can't be used, so nobody knows. */
  | { kind: "stuck"; rule: string; detail: string };

/** What the exit checklist says about one position at this price. */
function judge(open: OpenEntry, quote: Quote, held: number, tradable: boolean, boughtToday: boolean, limits: ResolvedLimits, now: Date): Verdict {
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

/** Whether selling this stock today would undo a purchase made today, by Dawn or by you. */
async function boughtToday(db: PrismaClient, entry: Order, now: Date): Promise<boolean> {
  if (etDate(entry.startedAt) === etDate(now)) return true;
  return dayTradeActivity(await loadOrders(db, [{ priceObservedAt: now }]), now).boughtToday.includes(entry.symbol);
}

/** One look at every position, and a sale for each one that needs it. */
export async function sellAtLevels(db: PrismaClient, broker: OrderBroker, options: ExitOptions, timer: ExitTimer): Promise<Exited[]> {
  const now = options.clock();
  if (!options.anyTime && !sessionLabel(now).open) return [];
  if ((await readKillSwitch(db)).exitsHalted) return [];
  const open = await openEntries(db);
  if (open.length === 0) return [];
  // While something has to be sold, every pass counts.
  const askedLately = (e: OpenEntry, rule: string) => e.check?.rule === rule && now.getTime() - e.check.updatedAt.getTime() < NOT_HELD_WAIT_MS;
  const urgent = open.some((e) => e.check?.dueSince && !askedLately(e, "held") && !askedLately(e, "split"));
  if (!urgent && timer.at !== null && now.getTime() - timer.at < EXIT_EVERY_MS) return [];
  timer.at = now.getTime();

  let look: Look;
  try {
    look = lookSchema.parse(await broker.look([...new Set(open.map((e) => e.entry.symbol))]));
  } catch {
    for (const e of open) await save(db, e, { rule: "broker", detail: "The broker couldn't be read, so the stop and target weren't checked." }, options.clock());
    return [];
  }
  const readAt = options.clock();
  // The same reading may show an order Dawn didn't place.
  await recordOrders(db, look.orders, readAt);
  await stopOnUnknownOrders(db, readAt);
  const limits = await loadLimits(db, readAt);
  const out: Exited[] = [];
  const due: { open: OpenEntry; reason: ExitReason }[] = [];
  for (const e of open) {
    const quote = look.quotes.find((q) => q.symbol === e.entry.symbol);
    // The account is read right before a sale. Until then the shares count as held.
    const verdict: Verdict = quote ? judge(e, quote, e.remaining, true, await boughtToday(db, e.entry, readAt), limits, readAt)
      : { kind: "stuck", rule: "quote", detail: "The broker gave no price for this stock." };
    // A stop never waits for a split to be ruled out.
    if (verdict.kind === "sell" && (askedLately(e, "held") || (verdict.reason !== "stop" && askedLately(e, "split")))) continue;
    await saveVerdict(db, e, verdict, quote, readAt);
    if (verdict.kind === "sell") due.push({ open: e, reason: verdict.reason });
  }
  // Stops first: a falling price can't wait. Then the ones that have to go before the close.
  due.sort((a, b) => URGENCY.indexOf(a.reason) - URGENCY.indexOf(b.reason));
  const split = new Set<string>();
  for (const { open: e } of due) {
    // Its other buys were read on the old scale, so they wait for the next pass too.
    if (split.has(e.entry.symbol)) continue;
    const result = await sellOne(db, broker, options, e, limits);
    out.push({ entryId: e.entry.id, ...result });
    if (result.outcome === "split") split.add(e.entry.symbol);
  }
  if (split.size > 0) timer.at = null; // the next pass looks again at once
  return out;
}

type Outcome = Omit<Exited, "entryId">;

/** Orders a sale has to wait for. Not a buy with no clear answer: it may never have gone out, and these shares are held either way. */
const IN_THE_WAY = { finishedAt: null, OR: [{ side: "sell" }, { status: { not: "unknown" } }] };

/** How many shares of a stock Dawn has ever sold. */
const soldShares = async (db: PrismaClient | Prisma.TransactionClient, symbol: string): Promise<number> =>
  (await db.order.aggregate({ where: { symbol, side: "sell" }, _sum: { filledQty: true } }))._sum.filledQty ?? 0;

/** Sells what's left of one buy: checks again on a new price and account, then previews, writes down and sends. */
async function sellOne(db: PrismaClient, broker: OrderBroker, { clock }: ExitOptions, open: OpenEntry, limits: ResolvedLimits): Promise<Outcome> {
  const { entry } = open;
  const { id, symbol } = entry;
  const wait = async (rule: string, detail: string): Promise<Outcome> => {
    await save(db, open, { rule, detail }, clock());
    return { outcome: "waiting", rule };
  };

  const blocker = await db.order.findFirst({ where: { symbol, ...IN_THE_WAY }, orderBy: { side: "desc" } });
  if (blocker) {
    return wait("duplicate", blocker.side === "sell" ? "A sale of this stock hasn't finished yet." : "A buy of this stock is being cancelled first.");
  }
  // A broker that keeps saying no isn't asked every few seconds.
  const refused = open.sales.length - 1 - open.sales.findLastIndex((s) => s.status !== "rejected");
  const last = open.sales.at(-1);
  if (refused > 0 && last?.finishedAt && clock().getTime() - last.finishedAt.getTime() < retryWaitMs(refused)) return wait("refused", "The broker refused the sale. Dawn tries again in a few minutes.");

  // 1. The exit checklist, on a price and account read now.
  const askedAt = clock();
  const soldBefore = await soldShares(db, symbol);
  let fresh: Fresh;
  try {
    fresh = freshSchema.parse(await broker.fresh(symbol));
  } catch {
    return wait("broker", "The broker couldn't be read, so the sale can't be checked.");
  }
  const { quote, portfolio } = fresh;
  if (quote.symbol !== symbol) return wait("broker", "The broker answered with a different stock's price.");
  const readAt = clock();
  if (Math.abs(readAt.getTime() - portfolio.ts.getTime()) > MAX_READING_AGE_MS) return wait("stale", "The broker's account reading isn't current.");
  await recordOrders(db, portfolio.orders, readAt);
  await stopOnUnknownOrders(db, readAt);
  // A split looks like a crash or a jump, so it's ruled out first.
  const sign = await lookForSplit(db, symbol, { last: quote.last, closes: fresh.closes, positions: portfolio.positions, orders: portfolio.orders }, readAt);
  if (sign.kind === "split") {
    if (await saveSplit(db, symbol, sign.ratio, sign.proof, sign.stored, readAt)) {
      // So Positions shows the new share count at once. A failure is recorded there, and the next refresh reads the account anyway.
      const none = async () => [];
      await ingestPortfolio(db, { now: readAt, provider: { name: broker.name, getDailyBars: none, getQuotes: none, drainCost: () => 0, getPortfolio: async () => ({ ...portfolio, ts: readAt }) } });
      return { outcome: "split" };
    }
    return wait("split", `This stock split ${ratioText(sign.ratio)}, and Dawn couldn't update its numbers yet.`);
  }
  // Whole shares only, rounded down: never more than the account holds.
  const held = Math.floor(portfolio.positions.filter((p) => p.symbol === symbol).reduce((sum, p) => sum + p.quantity, 0));
  const verdict = judge(open, quote, held, fresh.tradable, await boughtToday(db, entry, readAt), limits, readAt);
  await saveVerdict(db, open, verdict, quote, readAt);
  if (verdict.kind !== "sell") return { outcome: "waiting", rule: verdict.kind === "watching" ? "crossed" : verdict.rule };
  const { quantity, limitCents, reason } = verdict;
  // Without proof of a split, a price at the stop is a real fall, and sells. Anything else can wait: after a
  // reverse split, the share count could be wrong.
  if (sign.kind === "unclear" && reason !== "stop") return wait("split", sign.detail);

  // 2. The broker has to read the sale the way Dawn wrote it.
  const attempt = open.sales.length + 1;
  const order: OrderToSend = { key: `dawn-sell-${id}-${attempt}`, symbol, side: "sell", type: "limit", quantity, limitCents };
  const preview = await checkPreview(broker, order);
  if (preview.kind === "unread") return wait("broker", "The broker couldn't preview the sale.");
  if (preview.kind === "different") {
    await turnOn(db, "order-problem", clock());
    return wait("preview", preview.what ? `The broker's preview had a different ${preview.what} from the sale Dawn asked for, so nothing was sent.` : "The broker's preview couldn't be read, so nothing was sent.");
  }
  if (clock().getTime() - askedAt.getTime() > MAX_SEND_MS) return wait("slow", "Checking took too long, so the price may have moved.");

  // 3. Written down first. From here on this sale is never sent again.
  const started = clock();
  const row = await writeDown(db, {
    entryId: id, attempt, reason, key: order.key, symbol, side: "sell", quantity, limitCents, stopCents: open.stopCents, targetCents: open.targetCents,
    switchId: await latestSwitchId(db), startedAt: started, cancelAfter: new Date(started.getTime() + EXIT_ORDER_MS),
  }, async (tx, created) => {
    if ((await readKillSwitch(tx)).exitsHalted) throw new Gone();
    const now = (await openEntries(tx)).find((e) => e.entry.id === id);
    if (!now || now.remaining < quantity || now.splits.length !== open.splits.length) throw new Gone();
    const others = { symbol, id: { not: created.id } };
    if ((await tx.order.count({ where: { ...others, ...IN_THE_WAY } })) > 0) throw new Gone();
    // Shares sold since the account was read may be the ones that reading showed.
    if ((await soldShares(tx, symbol)) !== soldBefore) throw new Gone();
  });
  if (!row) return { outcome: "gone" };

  // 4. Sent once.
  const outcome = await placeOnce(db, broker, row, order, clock);
  return outcome === "stopped" ? { outcome, rule: "link" } : { outcome };
}

type Note = { rule: string | null; detail: string | null; checkedAt?: Date; lastCents?: number; dueSince?: Date | null };

/** Keeps the monitor's last look, and a line in the log the first time each day that a rule holds a sale up. */
async function save(db: PrismaClient, { entry }: OpenEntry, note: Note, now: Date): Promise<void> {
  await db.exitCheck.upsert({ where: { entryId: entry.id }, create: { entryId: entry.id, ...note, updatedAt: now }, update: { ...note, updatedAt: now } });
  // Neither level reached has no detail, and waiting for another order is normal.
  if (!note.rule || !note.detail || note.rule === "duplicate") return;
  const today = etToUtc(etDate(now), 0);
  if ((await db.riskEvent.count({ where: { orderId: entry.id, rule: note.rule, ts: { gte: today } } })) === 0) {
    await db.riskEvent.create({ data: { ts: now, orderId: entry.id, rule: note.rule, detail: note.detail } });
  }
}

async function saveVerdict(db: PrismaClient, open: OpenEntry, verdict: Verdict, quote: Quote | undefined, now: Date): Promise<void> {
  // A price nobody could use leaves the last check, and whatever was due, as they were.
  if (verdict.kind === "stuck") return save(db, open, { rule: verdict.rule, detail: verdict.detail }, now);
  const seen = { checkedAt: now, lastCents: cents(quote!.last) };
  if (verdict.kind === "watching") return save(db, open, { ...seen, rule: "crossed", detail: null, dueSince: null }, now);
  if (verdict.kind === "held") return save(db, open, { ...seen, rule: verdict.rule, detail: verdict.detail, dueSince: null }, now);
  const current = await db.exitCheck.findUnique({ where: { entryId: open.entry.id }, select: { dueSince: true } });
  return save(db, open, { ...seen, rule: null, detail: null, dueSince: current?.dueSince ?? now }, now);
}
