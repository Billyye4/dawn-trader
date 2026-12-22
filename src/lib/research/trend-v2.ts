import { atr, rsi, sma, type PriceBar } from "@/lib/indicators";
import type { Exits } from "./simulate-exits";
import { byDate } from "./stats";

// The six trend-v2 candidates, exactly as pre-registered in
// docs/research/trend-v2-design.md. Research only: nothing live reads this.
// Changing a number here after the learn run is tuning and needs a new note.

/** Bars a stock needs before it can signal: today and the 252 before it. */
export const LOOKBACK = 252;
/** The most recent month, left out of the strength comparison. */
export const SKIP = 21;
export const NEAR_HIGH = 0.95;
export const LONG_AVERAGE = 200;
export const DIP_RSI_PERIOD = 2;
export const DIP_RSI_BELOW = 10;

export type Idea = "strength" | "near-high" | "dip";

/** 200%: DEFAULT_LIMITS' sameDayStopPct, the live day-of-purchase rule. */
const slow: Readonly<Exits> = Object.freeze({ stopAtr: 3, targetAtr: 6, maxBars: 60, sameDayStopPct: 200 });
const quick: Readonly<Exits> = Object.freeze({ stopAtr: 2, targetAtr: 3, maxBars: 5, sameDayStopPct: 200 });

export const EXITS: Readonly<Record<Idea, Readonly<Exits>>> = Object.freeze({ "strength": slow, "near-high": slow, "dip": quick });

export interface Candidate {
  id: string;
  idea: Idea;
  /** Buy only while SPY closes above its 200-day average. */
  marketFilter: boolean;
}

/** In a fixed order, which also settles an exact tie. */
export const CANDIDATES: readonly Candidate[] = Object.freeze(
  (["strength", "near-high", "dip"] as const).flatMap((idea) => [
    Object.freeze({ id: idea, idea, marketFilter: false }),
    Object.freeze({ id: `${idea}+market`, idea, marketFilter: true }),
  ]),
);

export interface BarSignals {
  /** ATR(14), the size every exit is measured in. */
  atr: number;
  ideas: Readonly<Record<Idea, boolean>>;
  marketUp: boolean;
}

const dateKey = (b: PriceBar) => b.ts.toISOString().slice(0, 10);

/** Whether SPY closed above its 200-day average, by date. A date without 200 SPY bars has no entry. */
export function marketByDate(spy: readonly PriceBar[]): Map<string, boolean> {
  const closes = spy.map((b) => b.close);
  const out = new Map<string, boolean>();
  for (let i = LONG_AVERAGE - 1; i < spy.length; i++) out.set(dateKey(spy[i]), closes[i] > sma(closes.slice(0, i + 1), LONG_AVERAGE)!);
  return out;
}

/**
 * Every idea's signal on each bar, using that bar and earlier ones only. Null
 * where any idea couldn't be worked out (too little history, no volatility, or
 * SPY missing on a date it needs), so all six candidates and their shifted
 * runs choose from the same days.
 */
export function signalsFor(bars: readonly PriceBar[], spy: readonly PriceBar[]): (BarSignals | null)[] {
  const spyBars = byDate(spy), market = marketByDate(spy);
  const closes = bars.map((b) => b.close);
  return bars.map((bar, i) => {
    if (i < LOOKBACK) return null;
    const volatility = atr(bars.slice(0, i + 1));
    const marketUp = market.get(dateKey(bar));
    const from = bars[i - LOOKBACK], to = bars[i - SKIP];
    const spyFrom = spyBars.get(dateKey(from)), spyTo = spyBars.get(dateKey(to));
    if (volatility === null || volatility <= 0 || marketUp === undefined || !spyFrom || !spyTo) return null;
    const upTo = closes.slice(0, i + 1);
    const high = bars.slice(i - LOOKBACK + 1, i + 1).reduce((m, b) => Math.max(m, b.high), 0);
    return {
      atr: volatility, marketUp,
      ideas: {
        "strength": to.close / from.close > spyTo.close / spyFrom.close,
        "near-high": bar.close >= NEAR_HIGH * high,
        "dip": bar.close > sma(upTo, LONG_AVERAGE)! && rsi(upTo, DIP_RSI_PERIOD)! < DIP_RSI_BELOW,
      },
    };
  });
}

export function fires(c: Candidate, s: BarSignals | null): boolean {
  return s !== null && s.ideas[c.idea] && (!c.marketFilter || s.marketUp);
}
