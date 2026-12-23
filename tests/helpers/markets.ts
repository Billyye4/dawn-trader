import type { PriceBar } from "@/lib/indicators";
import { rng } from "@/lib/research/baseline";
import type { DaySignal } from "@/lib/research/hold-v1";
import { levels } from "@/lib/screen/rules";
import { trendStrength } from "@/lib/agent/baselines";

// Whole made-up markets, for checking how often a research test is fooled and
// what it can find. Every price is invented: stocks share the market's moves
// and their group's, and add their own.

export interface MarketKind {
  /** Some stocks grow faster than others, by up to this much a day either way. */
  uneven?: number;
  /** Rough patches: volatility drifts up and down, and a day in 50 is three times wilder. */
  rough?: boolean;
  /**
   * A real effect: each day's extra growth per unit of trend strength the day
   * before (capped at 4 units). Above 0, strong stocks keep rising. Below 0, they fall back.
   */
  strengthPays?: number;
  /**
   * Highs and lows as if the price moved without a break from the open to the
   * close. Without it a price jumps in 6 steps a day and can skip past a stop
   * that a test still fills exactly, which made stops look several points a
   * year better than they are. The first step stays a jump: it's the overnight gap.
   */
  smooth?: boolean;
}

const GROUPS = 8, STEPS = 6;

/** Running versions of screen()'s numbers, so hundreds of markets run quickly. A test checks they match it. */
export function signalTracker() {
  const closes: number[] = [], volumes: number[] = [];
  let atr = 0, gain = 0, loss = 0, before: PriceBar | null = null;
  return (b: PriceBar): DaySignal | null => {
    const i = closes.length;
    const range = before ? Math.max(b.high - b.low, Math.abs(b.high - before.close), Math.abs(b.low - before.close)) : b.high - b.low;
    atr = i < 14 ? atr + range / 14 : (atr * 13 + range) / 14;
    if (before) {
      const change = b.close - before.close, up = Math.max(0, change), down = Math.max(0, -change);
      if (i <= 14) { gain += up / 14; loss += down / 14; }
      else { gain = (gain * 13 + up) / 14; loss = (loss * 13 + down) / 14; }
    }
    closes.push(b.close);
    before = b;
    const usual = volumes.length >= 20 ? volumes.slice(-20).reduce((x, y) => x + y, 0) / 20 : null;
    volumes.push(b.volume);
    if (i < 49) return null;
    const sma50 = closes.slice(-50).reduce((x, y) => x + y, 0) / 50;
    const strength = trendStrength({ price: b.close, indicators: { sma50, atr14: atr } });
    if (strength === null) return null;
    const rsi = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
    return { atr, strength, passes: b.close > sma50 && rsi >= 40 && rsi <= 70 && usual !== null && b.volume >= usual && levels(b.close, atr).stop > 0 };
  };
}

/** `count` weekdays from `start`. */
export function weekdays(count: number, start = "2021-12-20"): Date[] {
  const out: Date[] = [];
  for (let t = Date.parse(start + "T00:00:00Z"); out.length < count; t += 86_400_000) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) out.push(new Date(t));
  }
  return out;
}

/** A market of `stocks` stocks over `days` weekdays, and an index that moves with it. */
export function madeUpMarket(seed: number, stocks: number, days: number, kind: MarketKind = {}) {
  const draw = rng(seed);
  const normal = () => Math.sqrt(-2 * Math.log(1 - draw())) * Math.cos(2 * Math.PI * draw());
  const dates = weekdays(days);
  let mood = 0;
  const shared = dates.map(() => {
    mood = 0.97 * mood + 0.12 * normal();
    const size = kind.rough ? Math.exp(mood) * (draw() < 0.02 ? 3 : 1) : 1;
    return {
      size,
      market: Array.from({ length: STEPS }, () => 0.0004 / STEPS + (0.01 * size / Math.sqrt(STEPS)) * normal()),
      groups: Array.from({ length: GROUPS }, () => 0.006 * size * normal()),
    };
  });
  const walk = (vol: number, beta: number, growth: number, group: number | null) => {
    const track = signalTracker(), bars: PriceBar[] = [], signals: (DaySignal | null)[] = [];
    let price = 100;
    dates.forEach((ts, d) => {
      const { size, market, groups } = shared[d], own = vol * size;
      const pull = Math.max(-4, Math.min(4, signals[d - 1]?.strength ?? 0)) * (kind.strengthPays ?? 0);
      const spread = ((beta * 0.01 * size) ** 2 + own * own) / STEPS; // one step's variance
      let open = 0, high = 0, low = 0;
      for (let k = 0; k < STEPS; k++) {
        const common = beta * market[k] + (group === null ? 0 : groups[group] / STEPS);
        const before = price;
        price *= Math.exp(common + (growth + pull - (own * own) / 2) / STEPS + (own / Math.sqrt(STEPS)) * normal());
        if (k === 0) open = high = low = price;
        high = Math.max(high, price); low = Math.min(low, price);
        if (kind.smooth && k > 0) {
          // The highest and lowest points of a random path between two known prices (a Brownian bridge).
          const middle = Math.log(before * price), gap = Math.log(price / before) ** 2;
          high = Math.max(high, Math.exp((middle + Math.sqrt(gap - 2 * spread * Math.log(1 - draw()))) / 2));
          low = Math.min(low, Math.exp((middle - Math.sqrt(gap - 2 * spread * Math.log(1 - draw()))) / 2));
        }
      }
      const bar = { ts, open, high, low, close: price, volume: 1_000_000 * Math.exp(0.35 * normal()) };
      bars.push(bar);
      signals.push(track(bar));
    });
    return { bars, signals };
  };
  const uneven = kind.uneven ?? 0;
  return {
    spy: walk(0.001, 1, 0, null).bars,
    stocks: Array.from({ length: stocks }, (_, s) =>
      walk(0.01 + 0.012 * draw(), 0.6 + 0.8 * draw(), (draw() * 2 - 1) * uneven, s % GROUPS)),
  };
}
