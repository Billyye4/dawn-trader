import type { PrismaClient } from "@/generated/prisma/client";
import { isExpired } from "@/lib/approvals/expiry";
import { heldBackText, isHeldBack, normalizeSymbols } from "@/lib/watchlist";
import { isReason, isSaleReason, MAX_EXTRA, NOTE_MAX, PICKS_V1 } from "./policy";
import { pickSymbols } from "./prices";

// Saving your own picks. Dawn sets every time itself, and nothing here edits or
// deletes a pick: it can only be withdrawn before its scoring starts, or marked
// sold, once. Nothing is bought or sold.

export type Saved = { ok: boolean; message: string };
export interface NewPick { symbol: string; reason: string; note: string; bought: boolean }

const no = (message: string): Saved => ({ ok: false, message });
const isDuplicate = (error: unknown) => (error as { code?: string }).code === "P2002";
const GONE = "That pick can't be changed. Reload the page.";

export async function logPick(db: PrismaClient, input: NewPick, now: Date): Promise<Saved> {
  const { valid, invalid } = normalizeSymbols([input.symbol]);
  if (invalid.length || valid.length !== 1) return no("Enter one symbol, like AAPL or BRK.B.");
  const [symbol] = valid, note = input.note.trim();
  if (symbol === PICKS_V1.benchmark) return no(`${symbol} is what picks are compared with, so it can't be one.`);
  if (isHeldBack(symbol)) return no(heldBackText([symbol]));
  if (!isReason(input.reason)) return no("Choose a reason.");
  if (!note) return no("Write down why, so you can check your reasoning later.");
  if (note.length > NOTE_MAX) return no(`Keep the note under ${NOTE_MAX} characters.`);

  const watchlist = (await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true }, orderBy: { symbol: "asc" } })).map((s) => s.symbol);
  if (!watchlist.includes(symbol)) {
    const extra = (await pickSymbols(db, now)).filter((s) => !watchlist.includes(s));
    if (!extra.includes(symbol) && extra.length >= MAX_EXTRA) return no(`Dawn follows up to ${MAX_EXTRA} picked stocks outside your watchlist. Add ${symbol} on Markets, or wait for older picks to finish.`);
  }
  try {
    await db.myPick.create({ data: {
      symbol, reason: input.reason, note, bought: input.bought, createdAt: now, openKey: symbol,
      watched: watchlist.filter((s) => s !== symbol && s !== PICKS_V1.benchmark),
    } });
  } catch (error) {
    if (isDuplicate(error)) return no(`You already have an open pick for ${symbol}. Log its sale first.`);
    throw error;
  }
  return { ok: true, message: `Saved your pick: ${symbol}.` };
}

/** Closes a pick with your reason for selling. The first answer stays. */
export async function sellPick(db: PrismaClient, id: number, reason: string, now: Date): Promise<Saved> {
  if (!isSaleReason(reason)) return no("Choose why you sold.");
  const { count } = await db.myPick.updateMany({ where: { id, openKey: { not: null } }, data: { soldAt: now, saleReason: reason, openKey: null } });
  return count === 1 ? { ok: true, message: "Sale saved." } : no(GONE);
}

/** For a pick logged by mistake. Refused once its scoring has started, so a bad result can't be hidden. */
export async function withdrawMyPick(db: PrismaClient, id: number, now: Date): Promise<Saved> {
  const pick = await db.myPick.findUnique({ where: { id }, select: { createdAt: true, openKey: true } });
  if (!pick?.openKey) return no(GONE);
  if (isExpired(pick.createdAt, now)) return no("Scoring has started, so this pick stays.");
  const { count } = await db.myPick.updateMany({ where: { id, openKey: { not: null } }, data: { withdrawnAt: now, openKey: null } });
  return count === 1 ? { ok: true, message: "Pick withdrawn. It stays in the list and isn't scored." } : no(GONE);
}
