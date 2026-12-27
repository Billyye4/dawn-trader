// The life of one order, as pure functions: which status can follow which, what
// a broker's order state means, and what a new reading of the account changes.
//
//   sending  -> written before the order goes out; nothing is known yet
//   unknown  -> it was sent, or may have been, and no clear answer came back.
//               Never sent again: Dawn looks for it in the account instead
//   open     -> the broker has it; some shares may be filled already
//   filled, cancelled, rejected, not-sent -> finished, for good
//
// "cancelled" with filled shares means the rest was cancelled. "not-sent" is
// your answer that an unknown order isn't in the account, or proof that the
// broker was never asked.

export const ORDER_STATUSES = ["sending", "unknown", "open", "filled", "cancelled", "rejected", "not-sent"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const NEXT: Record<OrderStatus, readonly OrderStatus[]> = {
  sending: ["unknown", "open", "filled", "cancelled", "rejected", "not-sent"],
  unknown: ["open", "filled", "cancelled", "rejected", "not-sent"],
  open: ["filled", "cancelled", "rejected"],
  filled: [],
  cancelled: [],
  rejected: [],
  "not-sent": [],
};

export const isOrderStatus = (s: string): s is OrderStatus => (ORDER_STATUSES as readonly string[]).includes(s);
export const canFollow = (from: OrderStatus, to: OrderStatus): boolean => NEXT[from].includes(to);
export const isFinished = (s: OrderStatus): boolean => NEXT[s].length === 0;

type BrokerMeaning = "open" | "filled" | "cancelled" | "rejected";

// Robinhood's order states, from its order tool's description.
const MEANING: Readonly<Record<string, BrokerMeaning>> = {
  new: "open", locate_completed: "open", queued: "open", unconfirmed: "open", confirmed: "open", inactive: "open",
  partially_filled: "open", pending_cancelled: "open",
  filled: "filled",
  cancelled: "cancelled", canceled: "cancelled", voided: "cancelled", partially_filled_rest_cancelled: "cancelled",
  rejected: "rejected", failed: "rejected", locate_failed: "rejected",
};

/** What a broker's state means to Dawn, or null for one it doesn't know. */
export const brokerMeaning = (state: string): BrokerMeaning | null => {
  const key = state.toLowerCase();
  return Object.hasOwn(MEANING, key) ? MEANING[key] : null;
};

export interface Progress {
  status: OrderStatus;
  quantity: number;
  filledQty: number;
}

/** One order as the broker reports it. */
export interface Reading {
  state: string;
  filledQuantity: number;
}

export type Step =
  | { kind: "same" }
  | { kind: "change"; status: OrderStatus; filledQty: number }
  /** The account says something that can't be right. Nothing is changed, and Dawn stops. */
  | { kind: "problem"; detail: string };

/**
 * What a reading changes. Readings can arrive late, so one that would undo a
 * fill or reopen a finished order is never applied.
 */
export function step(order: Progress, reading: Reading): Step {
  const problem = (detail: string): Step => ({ kind: "problem", detail });
  const meaning = brokerMeaning(reading.state);
  if (meaning === null) return problem("The broker reported an order state Dawn doesn't know.");
  const filled = reading.filledQuantity;
  if (!Number.isInteger(filled) || filled < 0) return problem("The broker reported a number of filled shares that isn't a whole number.");
  if (filled > order.quantity) return problem("The broker reported more shares filled than were ordered.");
  if (filled < order.filledQty) return problem("The broker reported fewer shares filled than before.");
  if (meaning === "filled" && filled !== order.quantity) return problem("The broker says the order is filled, but not for every share.");
  if (meaning === "rejected" && filled > 0) return problem("The broker says the order was rejected, but shares were filled.");
  if (meaning === order.status && filled === order.filledQty) return { kind: "same" };
  if (meaning === order.status && !isFinished(order.status)) return { kind: "change", status: meaning, filledQty: filled };
  if (!canFollow(order.status, meaning)) return problem("The broker changed an order that was already finished.");
  return { kind: "change", status: meaning, filledQty: filled };
}
