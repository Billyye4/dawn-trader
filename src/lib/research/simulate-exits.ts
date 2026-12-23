import type { Trade } from "@/lib/backtest/engine";
import type { PriceBar } from "@/lib/indicators";

// The backtest engine's trade simulation with adjustable exits, for designing
// new rule sets. With trend-v1's exits and no day-of-purchase rule it gives
// exactly the engine's trades (a property test checks it). The live engine,
// src/lib/backtest/engine.ts, stays as frozen with validation-v1.

export interface Exits {
  /** Stop and target distances from the entry, in ATR(14) at the signal. */
  stopAtr: number;
  targetAtr: number;
  /** Sold at the close of this bar, counting the day of purchase as 1. */
  maxBars: number;
  /**
   * Dawn avoids day trades. On the day of purchase a stop sells only once the
   * loss reaches this percent of the stop distance, and a target waits for the
   * next day (checklist exit rule "sameDay"). Null: ordinary exits from day 1.
   */
  sameDayStopPct: number | null;
}

function checkExits(x: Exits, costBps: number) {
  const positive = (n: number) => Number.isFinite(n) && n > 0;
  if (!positive(x.stopAtr) || !positive(x.targetAtr) || !Number.isInteger(x.maxBars) || x.maxBars < 1 ||
      (x.sameDayStopPct !== null && (!Number.isFinite(x.sameDayStopPct) || x.sameDayStopPct < 100 || x.maxBars < 2)) ||
      !Number.isFinite(costBps) || costBps < 0) throw new Error("Invalid exits.");
}

/**
 * Where a position sells on one bar, or null if it doesn't. A stop comes before
 * a target on the same bar, a gap past the stop fills at the open, and one past
 * the target fills at the target. `sameDayStopPct` applies on the day of purchase.
 */
export function exitOnBar(
  b: PriceBar, p: { entry: number; stop: number; target: number }, dayOfPurchase: boolean, sameDayStopPct: number | null,
): { price: number; outcome: "stop" | "target" } | null {
  if (dayOfPurchase && sameDayStopPct !== null) {
    const severe = p.entry - (p.entry - p.stop) * (sameDayStopPct / 100);
    return b.low <= severe ? { price: severe, outcome: "stop" } : null;
  }
  if (b.open <= p.stop) return { price: b.open, outcome: "stop" };
  if (b.open >= p.target) return { price: p.target, outcome: "target" };
  if (b.low <= p.stop) return { price: p.stop, outcome: "stop" };
  if (b.high >= p.target) return { price: p.target, outcome: "target" };
  return null;
}

/**
 * One position at a time. `enterAt(i)` returns ATR(14) when bar i signals an
 * entry, else null; it must use bars 0..i only. Entry is at the next open.
 */
export function simulateExits(bars: readonly PriceBar[], enterAt: (i: number) => number | null, x: Exits, costBps: number): Trade[] {
  checkExits(x, costBps);
  const trades: Trade[] = [];
  for (let i = 0; i < bars.length; i++) {
    const atr = enterAt(i);
    if (atr === null) continue;
    const next = bars[i + 1];
    const t: Trade = { signalAt: bars[i].ts.toISOString(), entryAt: next?.ts.toISOString() ?? null, exitAt: null,
      entry: next?.open ?? null, exit: null, stop: null, target: null, outcome: "pending", netReturnPct: null };
    if (!next) { trades.push(t); break; }
    const entry = next.open, stop = entry - x.stopAtr * atr, target = entry + x.targetAtr * atr;
    if (stop <= 0) continue;
    t.stop = stop; t.target = target;
    let end = i + 1;
    for (let j = i + 1; j < bars.length && j <= i + x.maxBars; j++) {
      end = j;
      const b = bars[j];
      const first = j === i + 1, sold = exitOnBar(b, { entry, stop, target }, first, x.sameDayStopPct);
      let exit: number | null = null;
      if (sold) { exit = sold.price; t.outcome = sold.outcome; }
      else if (j === i + x.maxBars) { exit = b.close; t.outcome = "time"; }
      if (exit !== null) {
        t.exit = exit; t.exitAt = b.ts.toISOString();
        t.netReturnPct = ((exit - entry) / entry - costBps / 10_000) * 100;
        break;
      }
    }
    trades.push(t);
    i = end; // no new signal on the exit bar
  }
  return trades;
}
