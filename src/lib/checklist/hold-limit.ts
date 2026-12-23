import { VALIDATION } from "@/lib/backtest/engine";
import { closeMinutes, isTradingDay, nextTradingDay } from "@/lib/market-calendar";
import { etParts } from "@/lib/worker/schedule";

// The time limit on a stock Dawn bought (ARCHITECTURE.md, "8. Exit monitor").
// One that has reached neither its stop nor its target is sold near the close
// of trading day 20, as the backtest does. Two pre-registered tests kept this
// (see the exit monitor's section), and the number comes from the backtest's own
// settings, so the two can't drift apart. It's part of the tested rule, not a
// risk limit, so Settings doesn't offer it.

/** The trading day a stock is sold on, counting the day it was bought as day 1. */
export const HOLD_DAYS = VALIDATION.maxHoldingBars;

/** How long before the close the sale starts. Enough for several tries of a minute each. */
export const BEFORE_CLOSE_MINUTES = 15;

/** The ET date of trading day 20. */
export function lastDay(boughtAt: Date): string {
  const bought = etParts(boughtAt).date;
  let day = isTradingDay(bought) ? bought : nextTradingDay(bought);
  for (let n = 1; n < HOLD_DAYS; n++) day = nextTradingDay(day);
  return day;
}

/** Whether a stock bought then should be sold by now: from 15 minutes before the close of day 20, and any time after that day. */
export function timeIsUp(boughtAt: Date, now: Date): boolean {
  const last = lastDay(boughtAt);
  const { date, minutes } = etParts(now);
  return date > last || (date === last && minutes >= closeMinutes(last) - BEFORE_CLOSE_MINUTES);
}
