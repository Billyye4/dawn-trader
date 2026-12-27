import type { Order, PrismaClient } from "@/generated/prisma/client";
import { latestSwitchId } from "@/lib/approvals/store";
import { timeIsUp } from "@/lib/checklist/hold-limit";
import type { ResolvedLimits } from "@/lib/checklist/limits";
import { etDate } from "@/lib/et-date";
import { readKillSwitch, turnOn } from "@/lib/kill-switch";
import { closeMinutes, isTradingDay, OPEN_MINUTES, previousTradingDay } from "@/lib/market-calendar";
import { etToUtc } from "@/lib/worker/schedule";
import { orderKey, type OrderBroker, type StopOrder } from "./broker";
import { openEntries, type OpenEntry } from "./entries";
import { boughtToday, judge, readForSale, stopLevelCents } from "./judge";
import { checkPreview, Gone, MAX_SEND_MS, placeOnce, retryWaitMs, writeDown, type PlaceOutcome } from "./submit";
import { isWaitingStop, releaseStop } from "./track";

// Stops held at the broker (ARCHITECTURE.md, "8. Exit monitor"). They protect
// shares while Dawn isn't running. Each buy gets one, for its own shares, once
// the buy is finished: at the severe level on the day of purchase, and at the
// stop you approved from the next trading day on.
//
// The same shares are never offered twice. A stop is confirmed gone before
// Dawn sells them another way or places a new stop, and the database refuses a
// second unfinished sale of one buy. A stop is sent once, like any order.
//
// Whenever none is held, Dawn watches the price every minute and sells by
// itself, which is also all it does with a broker that can't hold stops.

/** How often prices are read while the broker holds the stop. Each look at a real broker uses Claude tokens. */
export const HELD_EVERY_MS = 15 * 60_000;
/** Closer to the target than this, in hundredths of a percent, prices are read every minute. */
export const NEAR_TARGET_BPS = 200;
/** How long to wait when the account or a possible split has to sort itself out first. */
const SETTLE_WAIT_MS = 5 * 60_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** What ExitCheck.rule says while a finished buy has no stop at a broker that could hold one. */
export const NO_STOP = "no-stop";
/** What ExitCheck.rule says while the broker's own stop should be selling. */
export const BROKER_SELLS = "broker-sells";

/** When a stop was last tried, and why there's none. In memory: a restart just tries again. */
export type StopTries = Map<number, { at: number; wait: number; detail: string }>;

/** Whether the broker holds a stop for these shares as far as Dawn knows: accepted, not being cancelled, and there at the last look. */
export const isHeld = (stop: Order | null): stop is Order => stop !== null && isWaitingStop(stop) && stop.looks === 0;

/** Whether the broker's stop is the one that should sell at this price. */
export const isReached = (stop: Order | null, lastCents: number): boolean => stop !== null && isWaitingStop(stop) && lastCents <= stop.limitCents;

/** Whether this position is safe enough to look at only now and then. */
export function canWait({ entry, stop, check, targetCents }: OpenEntry, now: Date): boolean {
  const last = check?.lastCents;
  if (!isHeld(stop) || last === null || last === undefined) return false;
  // The broker said yes, but a refusal can still follow. One look in the account settles it.
  if (stop.lastLookAt === null) return false;
  // Once its price is reached, a stop is selling, so it's followed closely.
  if (stop.filledQty > 0 || check?.rule === BROKER_SELLS) return false;
  return last * 10_000 < targetCents * (10_000 - NEAR_TARGET_BPS) && !timeIsUp(entry.startedAt, now);
}

/** Stops that ended without selling everything and without Dawn asking, one after another up to now. A broker may end one for a split, which isn't a failure. */
function failures({ sales, splits }: OpenEntry): Order[] {
  const split = splits.at(-1)?.foundAt;
  const stops = sales.filter((s) => s.type === "stop" && (!split || s.startedAt >= split));
  const failed = (s: Order) => s.finishedAt !== null && s.status !== "filled" && s.cancelReason === null;
  return stops.slice(stops.findLastIndex((s) => !failed(s)) + 1);
}

/** Why the last stop isn't there. */
const ended = (stop: Order): string =>
  stop.status === "rejected" ? "The broker refused the stop." : stop.status === "not-sent" ? "The last stop never reached the broker." : "The broker ended the stop without selling.";

const WATCHING = "Dawn checks the price every minute instead, while it's running.";

/** Since when a finished buy has had no stop. */
export const unprotectedSince = ({ entry, sales }: Pick<OpenEntry, "entry" | "sales">): Date =>
  // Tries that never became a stop don't count: they protected nothing.
  sales.findLast((s) => s.type === "stop" && s.brokerId !== null && s.finishedAt !== null)?.finishedAt ?? entry.finishedAt ?? entry.startedAt;

/** The last time the market closed. */
export function lastClose(now: Date): Date {
  const today = etDate(now);
  const close = (date: string) => etToUtc(date, closeMinutes(date));
  return isTradingDay(today) && now >= close(today) ? close(today) : close(previousTradingDay(today));
}

/** Whether the market opened after this look, so the levels may have changed since: the day of purchase is over, or a night has passed. */
export const openedSince = (lookedAt: Date, now: Date): boolean => {
  const today = etDate(now);
  const open = etToUtc(today, OPEN_MINUTES);
  return isTradingDay(today) && lookedAt < open && now >= open;
};

export type Kept =
  /** The right stop is held, or there's nothing to hold one for. */
  | { kind: "fine" }
  | { kind: "tried"; outcome: PlaceOutcome; detail: string | null }
  | { kind: "none"; detail: string }
  /** Something changed, so everything has to be judged again at once. */
  | { kind: "again" };

/**
 * Makes sure the right stop is held for one position that doesn't have to be sold now, or with `saleHeldUp`
 * for one that should be sold at its target or on day 20 but can't be.
 */
export async function keepStop(db: PrismaClient, broker: OrderBroker, clock: () => Date, open: OpenEntry, limits: ResolvedLimits, tries: StopTries, saleHeldUp = false): Promise<Kept> {
  const { entry, stop, remaining } = open;
  const { id, symbol } = entry;
  // The rest of the buy may still fill. Until it's finished, Dawn watches every minute.
  if (entry.finishedAt === null) return { kind: "fine" };
  const now = clock();
  const none = (detail: string, wait = MINUTE): Kept => {
    const full = `No stop is held for this stock. ${detail} ${WATCHING}`;
    tries.set(id, { at: now.getTime(), wait, detail: full });
    return { kind: "none", detail: full };
  };
  if (stop && stop.status !== "open") return { kind: "none", detail: `Dawn is checking whether its stop reached the broker. ${WATCHING.replace("instead, ", "")}` };
  if (stop && stop.cancelReason !== null) return { kind: "none", detail: "The old stop is being cancelled, so a new one can take its place." };
  const level = stopLevelCents(open, await boughtToday(db, entry, now), limits);
  if (stop) {
    // One that has started selling is left to finish.
    if (stop.filledQty > 0 || level === null || (stop.limitCents === level && stop.quantity === remaining)) { tries.delete(id); return { kind: "fine" }; }
  }
  if (level === null) return none("The risk limits can't be read, or the stop price is too low.", SETTLE_WAIT_MS);

  // A reason that hasn't had time to change is repeated without asking the broker.
  const tried = tries.get(id);
  if (tried && now.getTime() - tried.at < tried.wait) return { kind: "none", detail: tried.detail };
  const failed = failures(open);
  const last = failed.at(-1);
  if (last && now.getTime() - last.finishedAt!.getTime() < retryWaitMs(failed.length)) return { kind: "none", detail: `No stop is held for this stock. ${ended(last)} ${WATCHING}` };

  // 1. Everything that could go wrong is checked before the old stop is given up.
  const reading = await readForSale(db, broker, open, clock);
  if (reading.kind === "split") return { kind: "again" };
  if (reading.kind === "no") return none(reading.detail.replace("so the sale can't", "so a stop can't"));
  if (reading.sign.kind === "unclear") return none(reading.sign.detail, SETTLE_WAIT_MS);
  if (reading.tradeApprovals !== false) return none("Robinhood holds Dawn's orders for your approval, so a stop would wait for you too.", SETTLE_WAIT_MS);
  if (reading.held < remaining) return none("The account shows fewer shares than Dawn bought.", SETTLE_WAIT_MS);
  const verdict = judge(open, reading.quote, reading.held, reading.tradable, await boughtToday(db, entry, reading.readAt), limits, reading.readAt);
  // A stop at or above the price would be refused, or sell at once.
  if (verdict.kind === "sell" && !(saleHeldUp && verdict.reason !== "stop")) return { kind: "again" };
  if (verdict.kind === "stuck") return none(verdict.detail);
  const sold = await soldFrom(db, id);

  // 2. The old stop has to be gone first.
  if (stop) {
    await releaseStop(db, broker, stop, "Moving the stop.", clock);
    const gone = await db.order.findUniqueOrThrow({ where: { id: stop.id } });
    if (gone.finishedAt === null) return { kind: "none", detail: "The old stop is being cancelled, so a new one can take its place." };
    if (gone.filledQty > 0) return { kind: "again" };
  }

  // 3. The same steps as every order: the broker's preview, written down, sent once.
  const attempt = open.sales.filter((s) => s.type === "stop").length + 1;
  const order: StopOrder = { key: orderKey(), symbol, side: "sell", type: "stop", quantity: remaining, stopCents: level };
  const preview = await checkPreview(broker, order);
  if (preview.kind === "unread") return none("The broker couldn't preview the stop.");
  if (preview.kind === "hold") return none(preview.detail, SETTLE_WAIT_MS);
  if (preview.kind === "different") {
    await turnOn(db, "order-problem", clock());
    await db.riskEvent.create({ data: { ts: clock(), orderId: id, rule: "preview", detail: "The broker's preview of a stop wasn't the stop Dawn asked for, so it wasn't sent." } });
    return none(preview.what ? `The broker's preview had a different ${preview.what}, so nothing was sent.` : "The broker's preview couldn't be read, so nothing was sent.", SETTLE_WAIT_MS);
  }
  if (clock().getTime() - now.getTime() > MAX_SEND_MS) return none("Checking took too long, so the price may have moved.");
  const started = clock();
  const row = await writeDown(db, {
    entryId: id, attempt, reason: "stop", key: order.key, symbol, side: "sell", type: "stop", quantity: remaining, limitCents: level, stopCents: open.stopCents, targetCents: open.targetCents,
    // It has no end of its own. The column needs one, and nothing reads it for a stop.
    switchId: await latestSwitchId(db), startedAt: started, cancelAfter: new Date(started.getTime() + 90 * DAY),
  }, async (tx) => {
    if ((await readKillSwitch(tx)).exitsHalted) throw new Gone();
    const current = (await openEntries(tx)).find((e) => e.entry.id === id);
    if (!current || current.remaining !== remaining || current.splits.length !== open.splits.length) throw new Gone();
    if ((await soldFrom(tx, id)) !== sold) throw new Gone();
  });
  if (!row) return { kind: "again" };
  const outcome = await placeOnce(db, broker, row, order, clock);
  tries.delete(id);
  return { kind: "tried", outcome, detail: outcome === "sent" ? null : `No stop is held for this stock. ${outcome === "rejected" ? "The broker refused the stop." : outcome === "not-sent" ? "The last stop never reached the broker." : "Dawn is checking whether it reached the broker."} ${WATCHING}` };
}

/** Shares of one buy that were ever sold. */
const soldFrom = async (db: Pick<PrismaClient, "order">, entryId: number): Promise<number> =>
  (await db.order.aggregate({ where: { entryId }, _sum: { filledQty: true } }))._sum.filledQty ?? 0;
