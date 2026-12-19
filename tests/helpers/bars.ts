import type { PriceBar } from "@/lib/indicators";

// Made-up daily bars for tests: a seeded random walk on weekdays.

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** `count` weekday bars from `start`, walking from 100 with daily moves up to ±`swing`. */
export function walk(seed: number, count: number, start = "2021-01-04", swing = 0.03, drift = 0.0005): PriceBar[] {
  const next = rng(seed);
  const bars: PriceBar[] = [];
  let close = 100;
  let t = Date.parse(start + "T00:00:00Z");
  while (bars.length < count) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) {
      const open = close * (1 + (next() - 0.5) * swing * 0.5);
      close = Math.max(1, open * (1 + drift + (next() - 0.5) * swing));
      const high = Math.max(open, close) * (1 + next() * swing * 0.5);
      const low = Math.min(open, close) * (1 - next() * swing * 0.5);
      bars.push({ ts: new Date(t), open, high, low, close, volume: 1_000_000 * (0.5 + next()) });
    }
    t += 86_400_000;
  }
  return bars;
}
