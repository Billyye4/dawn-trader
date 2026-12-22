import type { Order, PrismaClient } from "@/generated/prisma/client";
import { entryFacts } from "@/lib/approvals/check";
import { liveApproval, openApprovals, type LiveApproval } from "@/lib/approvals/store";
import { checkEntry } from "@/lib/checklist/checklist";
import type { Ceilings } from "@/lib/checklist/limits";
import { recordOrders } from "@/lib/ingest/ingest";
import { stopOnUnknownOrders, turnOn } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { freshSchema, placedSchema, previewDifference, previewSchema, type Fresh, type OrderBroker, type OrderToSend } from "./broker";
import { link } from "./link";
import { advance, stopForProblem } from "./record";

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

/** From reading the price to sending. The order's price limit holds either way. */
export const MAX_SEND_MS = 60_000;
/** An account reading older than this isn't "now". */
const MAX_READING_AGE_MS = 60_000;
const MINUTE = 60_000;

export interface SendOptions {
  clock: () => Date;
  ceilings: Ceilings | null;
  /** Send outside regular hours too. For the demo only. */
  anyTime?: boolean;
}

/** When each approval was last tried. In memory: a restart just tries again. */
export type Tries = Map<number, { count: number; at: number }>;

/** Each minute for the first 5 tries, then every 5 minutes. */
export const retryWaitMs = (tries: number): number => (tries <= 0 ? 0 : tries <= 5 ? MINUTE : 5 * MINUTE);

export type Sent = { suggestionId: number; outcome: "sent" | "rejected" | "unknown" | "stopped" | "waiting" | "gone"; rule?: string };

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
class Gone extends Error {}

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
  // The same reading may show an order Dawn didn't place. That stops everything.
  await recordOrders(db, portfolio.orders, readAt);
  await stopOnUnknownOrders(db, readAt);

  const current = await openApprovals(db, readAt);
  const approval = current.find((a) => a.suggestionId === id);
  if (!approval) return { outcome: "gone" };
  const pick = await db.suggestion.findUniqueOrThrow({ where: { id }, include: { run: { select: { screenRunId: true, candidatePolicy: true } } } });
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
  const order: OrderToSend = { key: `dawn-buy-${id}`, symbol, side: "buy", type: "limit", quantity, limitCents };
  let answer: unknown;
  try {
    answer = await broker.preview(order);
  } catch {
    return wait("broker", "The broker couldn't preview the order.");
  }
  const preview = previewSchema.safeParse(answer);
  const difference = preview.success ? previewDifference(order, preview.data) : "answer";
  if (difference) {
    await turnOn(db, "order-problem", clock());
    await db.riskEvent.create({ data: { ts: clock(), suggestionId: id, rule: "preview", detail: preview.success
      ? `The broker's preview had a different ${difference} from the order you approved, so nothing was sent.`
      : "The broker's preview couldn't be read, so nothing was sent." } });
    return { outcome: "stopped", rule: "preview" };
  }
  if (clock().getTime() - askedAt.getTime() > MAX_SEND_MS) return wait("slow", "Checking took too long, so the price may have moved.");

  // 3. Written down first. From here on it's never sent again.
  const started = clock();
  let row: Order;
  try {
    row = await db.$transaction(async (tx) => {
      // The write comes first, so it holds the database's write lock while the
      // approval and the kill switch are read again.
      const created = await tx.order.create({ data: {
        suggestionId: id, key: order.key, symbol, side: "buy", quantity, limitCents, stopCents, targetCents, switchId: approval.switchId, status: "sending",
        startedAt: started, cancelAfter: new Date(Math.min(started.getTime() + limits.limits.entryOrderMinutes * MINUTE, approval.expiresAt.getTime())),
      } });
      const live = await liveApproval(tx, id, started, true);
      if (!live || live.switchId !== approval.switchId || live.quantity !== quantity || live.limitCents !== limitCents) throw new Gone();
      if ((await tx.order.count({ where: { symbol, finishedAt: null, id: { not: created.id } } })) > 0) throw new Gone();
      await tx.orderEvent.create({ data: { orderId: created.id, at: started, status: "sending", filledQty: 0, detail: "Passed every check. Sending." } });
      return created;
    });
  } catch (error) {
    // Ended or already sent in the meantime: either way there's nothing to do.
    if (error instanceof Gone || (error as { code?: string }).code === "P2002") return { outcome: "gone" };
    throw error;
  }

  // 4. Sent once. Only a clear answer counts as one.
  let raw: unknown;
  try {
    raw = await broker.place(order);
  } catch {
    raw = null;
  }
  const placed = placedSchema.safeParse(raw);
  const at = clock();
  if (!placed.success) {
    await advance(db, row, { status: "unknown", detail: "No clear answer from the broker. Dawn is looking for the order in the account, and won't send it again." }, at);
    return { outcome: "unknown" };
  }
  if (placed.data.kind === "refused") {
    await advance(db, row, { status: "rejected", detail: "The broker refused the order." }, at);
    return { outcome: "rejected" };
  }
  const linked = await link(db, row.id, {
    brokerId: placed.data.brokerId, symbol, side: "buy", quantity, limitCents, state: "new", createdAt: started, placedAgent: null, agentInitiated: true,
  }, at, "Accepted by the broker.");
  if (!linked) {
    await stopForProblem(db, row.id, "The broker's answer names a different order from the one found in the account.", at);
    return { outcome: "stopped", rule: "link" };
  }
  return { outcome: "sent" };
}
