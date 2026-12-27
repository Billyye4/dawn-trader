import type { PrismaClient } from "@/generated/prisma/client";
import { entryFacts } from "@/lib/approvals/check";
import { liveApproval, openApprovals, type LiveApproval } from "@/lib/approvals/store";
import { checkEntry } from "@/lib/checklist/checklist";
import type { Ceilings } from "@/lib/checklist/limits";
import { recordOrders } from "@/lib/ingest/ingest";
import { stopOnUnknownOrders, turnOn } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { OLD_SCALE, readPast, splitAfter, storedCloses } from "@/lib/splits/store";
import { NOT_A_HELD_STOP } from "./activity";
import { freshSchema, orderKey, type Fresh, type OrderBroker, type OrderToSend } from "./broker";
import { checkPreview, Gone, MAX_READING_AGE_MS, MAX_SEND_MS, placeOnce, retryWaitMs, writeDown, type PlaceOutcome } from "./submit";

// Sends an approved order, once (ARCHITECTURE.md, "7. Order executor").
//
//   1. read the price and account now, and run the whole checklist again
//   2. compare the broker's preview with what you approved
//   3. write the order down as "sending", in a transaction that rereads your
//      approval and the kill switch
//   4. send it
//
// Before step 3 anything can stop it, and it's tried again later. After step 3
// it's never sent again, whatever happens: the row's unique suggestionId makes
// a second one impossible, and an unclear answer is looked up, not repeated.

const MINUTE = 60_000;

export interface SendOptions {
  clock: () => Date;
  ceilings: Ceilings | null;
  /** Send outside regular hours too. For the demo only. */
  anyTime?: boolean;
  /** How often prices are read while the broker holds every stop (exits.ts). For the demo only. */
  heldEveryMs?: number;
}

/** When each approval was last tried. In memory: a restart just tries again. */
export type Tries = Map<number, { count: number; at: number }>;

export type Sent = { suggestionId: number; outcome: PlaceOutcome | "waiting" | "gone"; rule?: string };

/** Tries every approval that can still be sent, one after another. */
export async function sendApproved(db: PrismaClient, broker: OrderBroker, options: SendOptions, tries: Tries): Promise<Sent[]> {
  const now = options.clock();
  if (!options.anyTime && !sessionLabel(now).open) return [];
  const open = await openApprovals(db, now);
  for (const id of tries.keys()) if (!open.some((a) => a.suggestionId === id)) tries.delete(id);
  const out: Sent[] = [];
  for (const approval of open) {
    const tried = tries.get(approval.suggestionId);
    if (tried && now.getTime() - tried.at < retryWaitMs(tried.count)) continue;
    tries.set(approval.suggestionId, { count: (tried?.count ?? 0) + 1, at: now.getTime() });
    out.push({ suggestionId: approval.suggestionId, ...(await sendOne(db, broker, options, approval)) });
  }
  return out;
}

type Outcome = Omit<Sent, "suggestionId">;

async function sendOne(db: PrismaClient, broker: OrderBroker, { clock, ceilings }: SendOptions, approved: LiveApproval): Promise<Outcome> {
  const id = approved.suggestionId;
  /** Not sent this time. Saved when the reason changes, so the inbox can say why. */
  const wait = async (rule: string, detail: string): Promise<Outcome> => {
    const { decidedAt } = await db.approval.findUniqueOrThrow({ where: { suggestionId: id }, select: { decidedAt: true } });
    const last = await db.riskEvent.findFirst({ where: { suggestionId: id, ts: { gte: decidedAt } }, orderBy: { id: "desc" } });
    if (last?.rule !== rule) await db.riskEvent.create({ data: { ts: clock(), suggestionId: id, rule, detail } });
    return { outcome: "waiting", rule };
  };

  // 1. The whole checklist, on a price and account read now.
  let fresh: Fresh;
  const askedAt = clock();
  try {
    fresh = freshSchema.parse(await broker.fresh(approved.symbol));
  } catch {
    return wait("broker", "The broker couldn't be read, so the order can't be checked.");
  }
  const { quote, portfolio } = fresh;
  if (quote.symbol !== approved.symbol) return wait("broker", "The broker answered with a different stock's price.");
  const readAt = clock();
  if (Math.abs(readAt.getTime() - portfolio.ts.getTime()) > MAX_READING_AGE_MS) return wait("stale", "The broker's account reading isn't current.");
  if (portfolio.tradeApprovals === undefined) return wait("tradeApprovals", "The broker's trade approvals setting couldn't be read.");
  if (broker.holdsStops && portfolio.tradeApprovals) return wait("tradeApprovals", "Robinhood holds Dawn's orders until you approve them in its app. A stop would wait too, so the shares wouldn't be protected. Turn trade approvals off there first.");
  // The same reading may show an order Dawn didn't place. That stops everything.
  await recordOrders(db, portfolio.orders, readAt);
  await stopOnUnknownOrders(db, readAt);

  const current = await openApprovals(db, readAt);
  const approval = current.find((a) => a.suggestionId === id);
  if (!approval) return { outcome: "gone" };
  const pick = await db.suggestion.findUniqueOrThrow({ where: { id }, include: { run: { select: { screenRunId: true, candidatePolicy: true } } } });
  if (await splitAfter(db, pick.symbol, pick.createdAt)) return wait("split", OLD_SCALE);
  // The stop and target come from the stored prices, so those have to be on the same scale as the broker's.
  const past = await readPast(db, pick.symbol, await storedCloses(db, pick.symbol), fresh.closes, readAt);
  if (past.kind !== "same") return wait("split", past.kind === "unknown" ? "Dawn couldn't compare this stock's past prices, so it can't rule out a stock split."
    : "This stock's past prices just changed, which usually means a stock split. Dawn won't buy it until its own prices match.");
  const { state, limits, unfinished } = await entryFacts(
    db, pick, current.filter((a) => a.suggestionId !== id), { quote: { ...quote, at: quote.ts }, account: { ...portfolio, at: portfolio.ts } }, readAt,
    { session: "regular", symbolTradable: fresh.tradable, approval: { expiresAt: approval.expiresAt } }, // the hours are checked by sendApproved
  );
  if (unfinished.includes(approval.symbol)) return wait("openOrder", `An order for ${approval.symbol} hasn't finished yet.`);
  const { symbol, quantity, limitCents, stopCents, targetCents } = approval;
  const result = checkEntry({ symbol, limitCents, stopCents, targetCents, approvedQuantity: quantity }, state, limits, ceilings);
  if (!result.ok) return wait(result.rule, result.detail);
  if (!limits.ok) return wait("limits", "The stored risk limits aren't valid."); // checkEntry already refused; this tells the compiler

  // 2. The broker's own reading of the order has to be the one you approved.
  const order: OrderToSend = { key: orderKey(), symbol, side: "buy", type: "limit", quantity, limitCents };
  const preview = await checkPreview(broker, order);
  if (preview.kind === "unread") return wait("broker", "The broker couldn't preview the order.");
  if (preview.kind === "hold") return wait(preview.rule, preview.detail);
  if (preview.kind === "different") {
    await turnOn(db, "order-problem", clock());
    await db.riskEvent.create({ data: { ts: clock(), suggestionId: id, rule: "preview", detail: preview.what
      ? `The broker's preview had a different ${preview.what} from the order you approved, so nothing was sent.`
      : "The broker's preview couldn't be read, so nothing was sent." } });
    return { outcome: "stopped", rule: "preview" };
  }
  if (clock().getTime() - askedAt.getTime() > MAX_SEND_MS) return wait("slow", "Checking took too long, so the price may have moved.");

  // 3. Written down first. From here on it's never sent again.
  const started = clock();
  const row = await writeDown(db, {
    suggestionId: id, key: order.key, symbol, side: "buy", quantity, limitCents, stopCents, targetCents, switchId: approval.switchId,
    startedAt: started, cancelAfter: new Date(Math.min(started.getTime() + limits.limits.entryOrderMinutes * MINUTE, approval.expiresAt.getTime())),
  }, async (tx, created) => {
    const live = await liveApproval(tx, id, started, true);
    if (!live || live.switchId !== approval.switchId || live.quantity !== quantity || live.limitCents !== limitCents) throw new Gone();
    if ((await tx.order.count({ where: { symbol, finishedAt: null, id: { not: created.id }, ...NOT_A_HELD_STOP } })) > 0) throw new Gone();
    if (await splitAfter(tx, symbol, pick.createdAt)) throw new Gone();
  });
  // Ended or already sent in the meantime: either way there's nothing to do.
  if (!row) return { outcome: "gone" };

  // 4. Sent once.
  const outcome = await placeOnce(db, broker, row, order, clock);
  return outcome === "stopped" ? { outcome, rule: "link" } : { outcome };
}
