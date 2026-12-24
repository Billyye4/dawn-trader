import type { Order } from "@/generated/prisma/client";
import { timeLeft } from "@/lib/approvals/expiry";
import { HOLD_DAYS, lastDay, timeIsUp } from "@/lib/checklist/hold-limit";
import { addDays, etDate } from "@/lib/et-date";
import { ratioText } from "@/lib/splits/ratio";
import { splitSteps, type OpenEntry } from "./entries";
import { isLost } from "./track";

/** An order's status in a few words, for the inbox and Positions. */
export function orderStatus(o: Order, now: Date): string {
  const some = o.filledQty > 0;
  const progress = `${o.filledQty} of ${o.quantity} filled`;
  switch (o.status) {
    case "sending": return "Sending";
    case "unknown": return isLost(o, now) ? "Needs your answer" : "Checking whether it went through";
    case "open": return o.cancelReason ? (some ? `Cancelling the rest, ${progress}` : "Cancelling") : `${some ? progress : "Open"}, ${timeLeft(o.cancelAfter, now)}`;
    case "filled": return "Filled";
    case "cancelled": return some ? `Cancelled, ${progress}` : `Cancelled, nothing ${o.side === "sell" ? "sold" : "bought"}`;
    case "rejected": return "Refused by the broker";
    case "not-sent": return "Not sent";
    default: return "Unknown status";
  }
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

const why = (reason: string | null) => (reason === "time" ? `day ${HOLD_DAYS}` : reason === "target" ? "target reached" : "stop reached");
const shortDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

/** "Buy 4 TEST at $20.01 or less", or for a sale why it's sold and which try it is. */
export function orderTitle(o: Order): string {
  if (o.side !== "sell") return `Buy ${o.quantity} ${o.symbol} at ${dollars(o.limitCents)} or less`;
  return `Sell ${o.quantity} ${o.symbol} at ${dollars(o.limitCents)} or more · ${why(o.reason)}${(o.attempt ?? 1) > 1 ? ` · try ${o.attempt}` : ""}`;
}

/** "today", "yesterday" or "9 days ago", in market time. */
export function boughtWhen(at: Date, now: Date): string {
  const [from, today] = [etDate(at), etDate(now)];
  if (from >= today) return "today";
  if (addDays(from, 1) === today) return "yesterday";
  return `${Math.round((Date.parse(today) - Date.parse(from)) / 86_400_000)} days ago`;
}

/** Where a price sits between the stop (0) and the target (1), for the bar on Positions. */
export function placeBetween(cents: number, stopCents: number, targetCents: number): number {
  if (targetCents <= stopCents) return 0;
  return Math.min(1, Math.max(0, (cents - stopCents) / (targetCents - stopCents)));
}

export interface ExitView {
  text: string;
  /** Nothing is protecting these shares, or a sale is held up. */
  warn: boolean;
}

/** What the exit monitor is doing about one position, in a sentence. */
export function exitStatus({ entry, sales, check, stopCents, targetCents }: OpenEntry, now: Date, state: { canSell: boolean; halted: boolean; marketOpen: boolean }): ExitView {
  if (!state.canSell) return { text: "Dawn can't place orders here, so it won't sell.", warn: true };
  const sale = sales.find((s) => s.finishedAt === null);
  if (sale && isLost(sale, now)) return { text: "Not protected: Dawn lost track of a sale and needs your answer below.", warn: true };
  if (sale && state.halted) return { text: "Not protected: you halted everything, so its sale is being cancelled.", warn: true };
  if (sale) return { text: "Selling now.", warn: false };
  if (state.halted) return { text: "Not protected: you halted everything.", warn: true };
  if (check?.dueSince) return { text: `Should be sold. ${state.marketOpen ? check.detail ?? "Dawn is sending the sale." : "Dawn tries again when the market opens."}`, warn: true };
  if (!state.marketOpen) return { text: "Checked again when the market opens.", warn: false };
  if (!check) return { text: "Waiting for the first price check.", warn: false };
  if (check.detail) return { text: check.detail, warn: check.rule !== "sameDay" };
  if (timeIsUp(entry.startedAt, now)) return { text: `It's trading day ${HOLD_DAYS} or later, so it sells at the next check.`, warn: false };
  const last = shortDate.format(new Date(`${lastDay(entry.startedAt)}T12:00:00Z`));
  return { text: `Sells at ${dollars(stopCents)} or below, at ${dollars(targetCents)} or above, or near the close on ${last} (day ${HOLD_DAYS}).`, warn: false };
}

/** "Split 2-for-1 on Dec 23: 2 shares became 4, and the stop moved from $19.00 to $9.50.", for each split since it was bought. */
export function splitLines(open: Pick<OpenEntry, "entry" | "sales" | "splits">): string[] {
  return splitSteps(open).map(({ ratio, foundAt, shares: [had, has], stopCents: [from, to] }) =>
    `Split ${ratioText(ratio)} on ${shortDate.format(new Date(`${etDate(foundAt)}T12:00:00Z`))}: ${had} ${had === 1 ? "share" : "shares"} became ${has}, and the stop moved from ${dollars(from)} to ${dollars(to)}.`);
}
