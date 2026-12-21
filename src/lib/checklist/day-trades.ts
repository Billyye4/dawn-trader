import { addDays, etDate } from "@/lib/et-date";

// Day-trade counting for the checklist's day-trade rule (ARCHITECTURE.md,
// "Day trades"). A day trade is buying and selling the same stock on the same
// day. Dawn avoids them: a small margin account with 4 or more in 5 trading
// days is flagged as a pattern day trader.
//
// Counted from the account's order history as Dawn reads it with each
// portfolio refresh, including orders you placed yourself. "The last 5 trading
// days" is read as the last 7 weekdays: a slight overcount, which is the safe
// direction. Exact trading days (market-calendar.ts) would loosen the rule. The
// history has each order's creation time, not its fill time; the phase 5
// executor records fills.

export interface OrderRow {
  symbol: string;
  side: string;
  state: string;
  createdAt: Date;
}

export interface DayTradeActivity {
  /** Day trades in the last 5 trading days (read as 7 weekdays), today included. */
  count: number;
  /** Symbols with a buy today that wasn't cancelled, rejected or failed, filled or still open. */
  boughtToday: readonly string[];
  /** Symbols with a sell today that wasn't cancelled, rejected or failed. */
  soldToday: readonly string[];
}

/** Weekdays the count looks back over, today included. */
export const DAY_TRADE_WEEKDAYS = 7;

const DEAD = new Set(["cancelled", "canceled", "rejected", "failed"]);
const FILLED = new Set(["filled", "partially_filled"]);

const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

/** The ET dates of the last `n` weekdays, today included when it's a weekday. */
export function lastWeekdays(today: string, n: number): string[] {
  const out: string[] = [];
  for (let d = today; out.length < n; d = addDays(d, -1)) {
    const w = weekday(d);
    if (w !== 0 && w !== 6) out.push(d);
  }
  return out;
}

/**
 * Day trades and today's activity as of `now`. Orders created after `now` are
 * ignored, so a dry run on an older suggestion sees only what existed then.
 * Each same-day pair of a filled buy and a filled sell counts once: buy, sell,
 * buy, sell is two day trades; two buys and one sell is one. A sale of shares
 * held from before, followed by a buy, also counts: an overcount, kept because
 * the order history doesn't say which shares were sold.
 */
export function dayTradeActivity(orders: readonly OrderRow[], now: Date): DayTradeActivity {
  const today = etDate(now);
  const window = new Set(lastWeekdays(today, DAY_TRADE_WEEKDAYS));
  const fills = new Map<string, { buys: number; sells: number }>();
  const boughtToday = new Set<string>();
  const soldToday = new Set<string>();
  for (const o of orders) {
    if (o.createdAt.getTime() > now.getTime()) continue;
    const state = o.state.toLowerCase();
    if (DEAD.has(state)) continue;
    const side = o.side.toLowerCase();
    if (side !== "buy" && side !== "sell") continue;
    const date = etDate(o.createdAt);
    if (date === today) (side === "buy" ? boughtToday : soldToday).add(o.symbol);
    if (!window.has(date) || !FILLED.has(state)) continue;
    const key = `${o.symbol} ${date}`;
    const f = fills.get(key) ?? { buys: 0, sells: 0 };
    if (side === "buy") f.buys++;
    else f.sells++;
    fills.set(key, f);
  }
  const count = [...fills.values()].reduce((sum, f) => sum + Math.min(f.buys, f.sells), 0);
  return { count, boughtToday: [...boughtToday].sort(), soldToday: [...soldToday].sort() };
}
