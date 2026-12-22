import type { Order } from "@/generated/prisma/client";
import { timeLeft } from "@/lib/approvals/expiry";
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
    case "cancelled": return some ? `Cancelled, ${progress}` : "Cancelled, nothing bought";
    case "rejected": return "Refused by the broker";
    case "not-sent": return "Not sent";
    default: return "Unknown status";
  }
}
