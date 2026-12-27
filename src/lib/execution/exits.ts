import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { latestSwitchId } from "@/lib/approvals/store";
import type { ExitReason } from "@/lib/checklist/checklist";
import { cents } from "@/lib/checklist/dry-run";
import { loadLimits } from "@/lib/checklist/limit-store";
import type { ResolvedLimits } from "@/lib/checklist/limits";
import { etDate } from "@/lib/et-date";
import { recordOrders } from "@/lib/ingest/ingest";
import { readKillSwitch, stopOnUnknownOrders, turnOn } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { etToUtc } from "@/lib/worker/schedule";
import { lookSchema, orderKey, type LimitOrder, type Look, type OrderBroker } from "./broker";
import { openEntries, type OpenEntry } from "./entries";
import { boughtToday, judge, readForSale, type Quote, type Verdict } from "./judge";
import { BROKER_SELLS, canWait, HELD_EVERY_MS, isReached, keepStop, lastClose, NO_STOP, openedSince, type StopTries } from "./stops";
import { checkPreview, Gone, MAX_SEND_MS, placeOnce, retryWaitMs, wasNeverMade, writeDown, type PlaceOutcome } from "./submit";
import { followStops, releaseStop, type Followed } from "./track";

export { exitLimitCents, UNDER_BID_BPS } from "./judge";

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
//
// A broker that can hold stops gets one for each buy (stops.ts). Then Dawn only
// has to watch for the target and day 20, so it looks far less often, and it
// has the stop cancelled before it sells the same shares itself.

/** How often prices are read while nothing has to be sold, and some stock has no stop at the broker or is near its target. */
export const EXIT_EVERY_MS = 60_000;
/** How long one sale may stay open before it's cancelled and priced again. */
export const EXIT_ORDER_MS = 60_000;
/** How long Dawn waits before asking again about shares the account didn't show, or a price that may be a split. */
export const NOT_HELD_WAIT_MS = 5 * 60_000;

/** How long Dawn waits after the broker wanted your approval for a sale or had a warning about it. */
const HOLD_WAIT_MS = 15 * 60_000;
const HOLDS = ["tradeApprovals", "warning"];

/** Which sales go out first when several are due. */
const URGENCY: readonly ExitReason[] = ["stop", "time", "target"];

export interface ExitOptions {
  clock: () => Date;
  /** Sell outside regular hours too. For the demo only. */
  anyTime?: boolean;
  /** How often to look while the broker holds every stop. For the demo, whose prices move in minutes. */
  heldEveryMs?: number;
}

/** When prices were last read for this. In memory: a restart just reads them again. */
export interface ExitTimer {
  at: number | null;
  /** The last tries at placing a stop at the broker. */
  stops?: StopTries;
}

/** A sale, or with `stop` a stop left at the broker. */
export type Exited = { entryId: number; outcome: PlaceOutcome | "waiting" | "gone" | "split"; rule?: string; stop?: true };
export interface ExitPass {
  exited: Exited[];
  /** Stops at the broker that changed. */
  followed: Followed[];
}

/** One look at every position: a sale for each one that needs it, and the right stop at the broker for the rest. */
export async function sellAtLevels(db: PrismaClient, broker: OrderBroker, options: ExitOptions, timer: ExitTimer): Promise<ExitPass> {
  const now = options.clock();
  const none: ExitPass = { exited: [], followed: [] };
  let open = await openEntries(db);
  if (open.length === 0) return none;
  const inHours = options.anyTime === true || sessionLabel(now).open;
  if (!inHours || (await readKillSwitch(db)).exitsHalted) return { ...none, followed: await watchStops(db, broker, options, open, inHours, timer) };
  const tries = (timer.stops ??= new Map());
  // While something has to be sold, every pass counts. So does a buy that just finished: it has no stop yet.
  const askedLately = (e: OpenEntry, rule: string, wait = NOT_HELD_WAIT_MS) => e.check?.rule === rule && now.getTime() - e.check.updatedAt.getTime() < wait;
  /** At the stop it's asked again sooner. */
  const onHold = (e: OpenEntry, atStop = false) => HOLDS.some((rule) => askedLately(e, rule, atStop ? EXIT_EVERY_MS : HOLD_WAIT_MS));
  const isDue = (e: OpenEntry) => e.check?.dueSince && e.check.rule !== BROKER_SELLS && !askedLately(e, "held") && !askedLately(e, "split") && !onHold(e);
  const isNew = (e: OpenEntry) => broker.holdsStops && e.entry.finishedAt !== null && !tries.has(e.entry.id) && !e.sales.some((s) => s.type === "stop");
  const every = open.every((e) => canWait(e, now)) ? (options.heldEveryMs ?? HELD_EVERY_MS) : EXIT_EVERY_MS;
  // The first look of a day never waits: a stop from the day of purchase moves then.
  const opened = timer.at !== null && options.anyTime !== true && openedSince(new Date(timer.at), now);
  if (!opened && !open.some((e) => isDue(e) || isNew(e)) && timer.at !== null && now.getTime() - timer.at < every) return none;
  timer.at = now.getTime();

  let look: Look;
  try {
    look = lookSchema.parse(await broker.look([...new Set(open.map((e) => e.entry.symbol))]));
  } catch {
    for (const e of open) await save(db, e, { rule: "broker", detail: "The broker couldn't be read, so the stop and target weren't checked." }, options.clock());
    return none;
  }
  const readAt = options.clock();
  // The same reading may show an order Dawn didn't place.
  await recordOrders(db, look.orders, readAt);
  await stopOnUnknownOrders(db, readAt);
  // A stop at the broker may have sold by itself.
  const followed = await followStops(db, broker, look, options.clock);
  if (followed.length > 0) open = await openEntries(db);
  const limits = await loadLimits(db, readAt);
  const exited: Exited[] = [];
  const due: { open: OpenEntry; reason: ExitReason }[] = [];
  const rest: OpenEntry[] = [];
  /** Buys whose sale the broker holds up, though not at the stop. */
  const heldUp = new Set<number>();
  for (const e of open) {
    const quote = look.quotes.find((q) => q.symbol === e.entry.symbol);
    // The account is read right before a sale. Until then the shares count as held.
    const verdict: Verdict = quote ? judge(e, quote, e.remaining, true, await boughtToday(db, e.entry, readAt), limits, readAt)
      : { kind: "stuck", rule: "quote", detail: "The broker gave no price for this stock." };
    // A stop never waits for a split to be ruled out.
    if (verdict.kind === "sell" && verdict.reason !== "stop" && onHold(e)) heldUp.add(e.entry.id);
    if (verdict.kind === "sell" && (askedLately(e, "held") || onHold(e, verdict.reason === "stop") || (verdict.reason !== "stop" && askedLately(e, "split")))) continue;
    await saveVerdict(db, e, verdict, quote, readAt);
    if (verdict.kind === "sell") due.push({ open: e, reason: verdict.reason });
    else if (verdict.kind !== "stuck") rest.push(e);
  }
  // Stops first: a falling price can't wait. Then the ones that have to go before the close.
  due.sort((a, b) => URGENCY.indexOf(a.reason) - URGENCY.indexOf(b.reason));
  const split = new Set<string>();
  let again = false;
  for (const { open: e, reason } of due) {
    // Its other buys were read on the old scale, so they wait for the next pass too.
    if (split.has(e.entry.symbol)) continue;
    const result = await sellOne(db, broker, options, e, limits);
    exited.push({ entryId: e.entry.id, ...result });
    if (result.outcome === "split") split.add(e.entry.symbol);
    if (reason !== "stop" && HOLDS.includes(result.rule ?? "")) heldUp.add(e.entry.id);
    // The price slipped back after its stop was cancelled, so a new one is due.
    if (result.rule === "crossed" && broker.holdsStops) again = true;
  }
  again ||= split.size > 0;
  if (broker.holdsStops) {
    for (const e of rest) {
      if (split.has(e.entry.symbol)) continue;
      const kept = await keepStop(db, broker, options.clock, e, limits, tries);
      if (kept.kind === "again") again = true;
      if (kept.kind === "tried") exited.push({ entryId: e.entry.id, outcome: kept.outcome, stop: true });
      if ((kept.kind === "none" || kept.kind === "tried") && kept.detail) await save(db, e, { rule: NO_STOP, detail: kept.detail }, options.clock());
    }
    // A sale at the target that can't go out gave up its stop for nothing, so the stop goes back.
    for (const e of heldUp.size > 0 ? await openEntries(db) : []) {
      if (!heldUp.has(e.entry.id) || split.has(e.entry.symbol)) continue;
      const kept = await keepStop(db, broker, options.clock, e, limits, tries, true);
      if (kept.kind === "tried") exited.push({ entryId: e.entry.id, outcome: kept.outcome, stop: true });
    }
  }
  if (again) timer.at = null; // the next pass looks again at once
  return { exited, followed };
}

/**
 * The broker's stops sell without Dawn, so they're followed when Dawn itself
 * doesn't sell too: after "Halt everything", and once after each close.
 */
async function watchStops(db: PrismaClient, broker: OrderBroker, { clock, heldEveryMs }: ExitOptions, open: readonly OpenEntry[], inHours: boolean, timer: ExitTimer): Promise<Followed[]> {
  const now = clock();
  const since = inHours ? new Date(now.getTime() - (heldEveryMs ?? HELD_EVERY_MS)) : lastClose(now);
  const old = open.filter((e) => e.stop?.status === "open" && (e.stop.lastLookAt ?? e.stop.startedAt) <= since);
  if (old.length === 0 || (timer.at !== null && now.getTime() - timer.at < EXIT_EVERY_MS)) return [];
  timer.at = now.getTime();
  try {
    const look = lookSchema.parse(await broker.look([...new Set(old.map((e) => e.entry.symbol))]));
    await recordOrders(db, look.orders, clock());
    await stopOnUnknownOrders(db, clock());
    return await followStops(db, broker, look, clock);
  } catch {
    return []; // asked again in a minute
  }
}

type Outcome = Omit<Exited, "entryId">;

/** Orders a sale has to wait for. Not a buy with no clear answer: it may never have gone out, and these shares are held either way. */
const IN_THE_WAY = { finishedAt: null, OR: [{ side: "sell" }, { status: { not: "unknown" } }] } satisfies Prisma.OrderWhereInput;
/** A stop for another buy's shares never is. Those shares are left out of what can be sold (judge.ts). */
const inTheWay = (symbol: string, entryId: number) => ({ symbol, ...IN_THE_WAY, NOT: { type: "stop", entryId: { not: entryId } } }) satisfies Prisma.OrderWhereInput;

/** How many shares of a stock Dawn has ever sold. */
const soldShares = async (db: PrismaClient | Prisma.TransactionClient, symbol: string): Promise<number> =>
  (await db.order.aggregate({ where: { symbol, side: "sell" }, _sum: { filledQty: true } }))._sum.filledQty ?? 0;

/** Sells what's left of one buy: checks again on a new price and account, then previews, writes down and sends. */
async function sellOne(db: PrismaClient, broker: OrderBroker, options: ExitOptions, open: OpenEntry, limits: ResolvedLimits): Promise<Outcome> {
  const { clock } = options;
  const { entry, stop } = open;
  const { id, symbol } = entry;
  const wait = async (rule: string, detail: string): Promise<Outcome> => {
    await save(db, open, { rule, detail }, clock());
    return { outcome: "waiting", rule };
  };

  // Its own stop is cancelled below, once everything else is ready. One with no clear answer may exist, so it blocks.
  const blocker = await db.order.findFirst({ where: { ...inTheWay(symbol, id), ...(stop?.status === "open" ? { id: { not: stop.id } } : {}) }, orderBy: { side: "desc" } });
  if (blocker) {
    return wait("duplicate", blocker.type === "stop" ? "Dawn doesn't know yet whether its stop reached the broker, and the same shares can't be sold twice."
      : blocker.side === "sell" ? "A sale of this stock hasn't finished yet." : "A buy of this stock is being cancelled first.");
  }
  // A broker that keeps saying no, or that Dawn's request keeps not reaching, isn't asked every few seconds.
  const tried = open.sales.filter((s) => s.type !== "stop");
  const refused = tried.length - 1 - tried.findLastIndex((s) => s.status !== "rejected" && !wasNeverMade(s));
  const last = tried.at(-1);
  if (refused > 0 && last?.finishedAt && clock().getTime() - last.finishedAt.getTime() < retryWaitMs(refused)) return wait("refused", last.status === "rejected" ? "The broker refused the sale. Dawn tries again in a few minutes." : "The sale never reached the broker. Dawn tries again in a few minutes.");

  // 1. The exit checklist, on a price and account read now.
  const askedAt = clock();
  const soldBefore = await soldShares(db, symbol);
  const reading = await readForSale(db, broker, open, clock);
  if (reading.kind === "split") return { outcome: "split" };
  if (reading.kind === "no") return wait(reading.rule, reading.detail);
  const { quote, held, tradable, sign, readAt } = reading;
  const verdict = judge(open, quote, held, tradable, await boughtToday(db, entry, readAt), limits, readAt);
  await saveVerdict(db, open, verdict, quote, readAt);
  if (verdict.kind !== "sell") return { outcome: "waiting", rule: verdict.kind === "watching" ? "crossed" : verdict.rule };
  const { quantity, limitCents, reason } = verdict;
  // Without proof of a split, a price at the stop is a real fall, and sells. Anything else can wait: after a
  // reverse split, the share count could be wrong.
  if (sign.kind === "unclear" && reason !== "stop") return wait("split", sign.detail);
  // With approvals on, the sale would only wait for you, so a stop that works isn't given up for it.
  if (stop && reason !== "stop" && reading.tradeApprovals !== false) return wait("tradeApprovals", "Robinhood holds Dawn's orders until you approve them in its app, so Dawn didn't send this sale.");
  if (stop) {
    if (reason === "stop" && isReached(stop, cents(quote.last))) return wait(BROKER_SELLS, "The price reached the stop, and the broker should be selling.");
    // The broker keeps the shares for its stop, and could sell them at any moment. Only once it's confirmed gone does
    // everything start over, on a new reading of what's left.
    await releaseStop(db, broker, stop, "Dawn is selling the shares itself.", clock);
    const now = (await openEntries(db)).find((e) => e.entry.id === id);
    if (!now) return { outcome: "gone" };
    if (now.stop) return wait("stop", "Its stop at the broker is being cancelled first, so the shares can't be sold twice.");
    return sellOne(db, broker, options, now, limits);
  }

  // 2. The broker has to read the sale the way Dawn wrote it.
  const attempt = tried.length + 1;
  const order: LimitOrder = { key: orderKey(), symbol, side: "sell", type: "limit", quantity, limitCents };
  const preview = await checkPreview(broker, order);
  if (preview.kind === "unread") return wait("broker", "The broker couldn't preview the sale.");
  if (preview.kind === "hold") return wait(preview.rule, preview.detail);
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
    if ((await tx.order.count({ where: { ...inTheWay(symbol, id), id: { not: created.id } } })) > 0) throw new Gone();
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
