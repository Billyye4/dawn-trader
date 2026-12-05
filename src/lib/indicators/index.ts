/** Pure indicators; input is an oldest-first prefix ending at the signal bar. */
export interface PriceBar {
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function validPeriod(period: number) {
  if (!Number.isInteger(period) || period < 1) throw new Error("Period must be a positive integer.");
}

export function sma(values: readonly number[], period: number): number | null {
  validPeriod(period);
  if (values.length < period) return null;
  return values.slice(-period).reduce((a, b) => a + b, 0) / period;
}

/** Wilder's original seed is the mean of the first period changes. */
export function rsi(closes: readonly number[], period = 14): number | null {
  validPeriod(period);
  if (closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const up = Math.max(0, change), down = Math.max(0, -change);
    if (i <= period) { gain += up / period; loss += down / period; }
    else { gain = (gain * (period - 1) + up) / period; loss = (loss * (period - 1) + down) / period; }
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export function atr(bars: readonly PriceBar[], period = 14): number | null {
  validPeriod(period);
  if (bars.length < period) return null;
  let value = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.high - b.low :
      Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
    if (i < period) value += tr / period;
    else value = (value * (period - 1) + tr) / period;
  }
  return value;
}

/** Reject invalid or ambiguous histories instead of silently sorting/deduplicating. */
export function validateBars(bars: readonly PriceBar[]): void {
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!Number.isFinite(b.ts.getTime()) || (i > 0 && b.ts <= bars[i - 1].ts) ||
        ![b.open, b.high, b.low, b.close].every(v => Number.isFinite(v) && v > 0) ||
        !Number.isFinite(b.volume) || b.volume < 0 ||
        b.high < Math.max(b.open, b.close, b.low) || b.low > Math.min(b.open, b.close)) {
      throw new Error("Invalid bars: expected strictly ordered, unique dates and finite OHLCV.");
    }
  }
}
