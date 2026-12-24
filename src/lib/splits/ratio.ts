// Stock splits, as pure functions: which split fits what Dawn sees, and what a
// split does to shares and prices.
//
// A crash changes today's price. A split also changes past prices, because the
// broker adjusts its history. So the main proof is that every recent close Dawn
// stored has moved by the same amount, and that amount is a real split.

/** `num` new shares for every `den` old ones: 2 and 1 for a 2-for-1 split, 1 and 10 for a 1-for-10. */
export interface Ratio {
  num: number;
  den: number;
}

export const NO_SPLIT: Ratio = { num: 1, den: 1 };

/** Days that must agree before past prices prove anything. */
export const MIN_DAYS = 5;
/** A stored close that differs by less than this was only corrected, or not changed at all. */
const SAME = 0.01;
/** The share of days that must fit a split exactly. */
const ENOUGH = 0.8;

const upTo = (n: number, from = 2) => Array.from({ length: n - from + 1 }, (_, i) => i + from);

/** Every split past prices can prove. Beyond 50 only round numbers, which are further apart than rounding can blur. */
const RATIOS: readonly Ratio[] = [
  ...upTo(50).map((num) => ({ num, den: 1 })), { num: 75, den: 1 }, { num: 100, den: 1 },
  ...[[3, 2], [5, 2], [7, 2], [4, 3], [5, 3], [5, 4], [7, 4], [6, 5], [7, 5], [8, 5], [9, 8], [11, 10], [21, 20], [26, 25], [103, 100], [51, 50]].map(([num, den]) => ({ num, den })),
  ...upTo(50).map((den) => ({ num: 1, den })), ...upTo(200, 11).map((n) => ({ num: 1, den: n * 5 })),
];

/**
 * The splits a share count can prove. Fewer, because a broker may pay cash for
 * part of a share: 3 shares after a 3-for-2 split can show as 4, which looks
 * like 4-for-3.
 */
const COUNTED: readonly Ratio[] = [
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 50].map((num) => ({ num, den: 1 })), { num: 3, den: 2 }, { num: 5, den: 2 },
  ...[2, 3, 4, 5, 10, 20, 25, 50, 100].map((den) => ({ num: 1, den })),
];

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Two splits, one after the other. */
export function combine(a: Ratio, b: Ratio): Ratio {
  const [num, den] = [a.num * b.num, a.den * b.den];
  const by = gcd(num, den);
  return { num: num / by, den: den / by };
}

export const isSame = (a: Ratio, b: Ratio): boolean => a.num * b.den === b.num * a.den;
export const inverse = ({ num, den }: Ratio): Ratio => ({ num: den, den: num });

/** "2-for-1", or "1-for-10" for a reverse split. */
export const ratioText = ({ num, den }: Ratio): string => `${num}-for-${den}`;

/** A price from before a split, at today's scale. Never under a cent. */
export const priceAfter = (cents: number, { num, den }: Ratio): number => Math.max(1, Math.round((cents * den) / num));
/** A share count from before a split, at today's scale. It can include part of a share. */
export const sharesAfter = (quantity: number, { num, den }: Ratio): number => (quantity * num) / den;

/** One day's close, as Dawn stored it and as the broker gives it now. */
export interface ClosePair {
  before: number;
  after: number;
}

export type PastPrices =
  /** Too few days to say anything. */
  | { kind: "unknown" }
  /** Nothing changed, or only single days were corrected. */
  | { kind: "same" }
  | { kind: "split"; ratio: Ratio }
  /** Past prices changed, but not in a way that any split explains. */
  | { kind: "odd" };

/** What the change in past closes means. */
export function comparePast(pairs: readonly ClosePair[]): PastPrices {
  const usable = pairs.filter((p) => p.before > 0 && p.after > 0 && Number.isFinite(p.before) && Number.isFinite(p.after));
  if (usable.length < MIN_DAYS) return { kind: "unknown" };
  const moved = usable.filter((p) => Math.abs(p.after / p.before - 1) > SAME && Math.abs(p.after - p.before) > 0.011);
  if (moved.length * 2 <= usable.length) return { kind: "same" };
  const factors = usable.map((p) => p.before / p.after).sort((a, b) => a - b);
  const middle = factors[Math.floor(factors.length / 2)];
  const off = (r: Ratio) => Math.abs(Math.log(r.num / r.den / middle));
  const ratio = RATIOS.reduce((best, r) => (off(r) < off(best) ? r : best));
  // Both prices are rounded to a cent, and a reverse split magnifies the old rounding.
  const scale = ratio.den / ratio.num;
  const fitting = usable.filter(({ before, after }) => Math.abs(before * scale - after) <= 0.006 * scale + 0.006);
  // One price corrected on the same day doesn't hide a split that the others all show.
  return fitting.length >= MIN_DAYS && fitting.length >= usable.length * ENOUGH ? { kind: "split", ratio } : { kind: "odd" };
}

/**
 * The split that explains a share count changing from `had` to `has` while the
 * price went from `close` to `last`, or null. The caller makes sure no order
 * changed the count.
 */
export function compareShares(had: number, has: number, close: number, last: number): Ratio | null {
  if (![had, has, close, last].every((n) => Number.isFinite(n) && n > 0)) return null;
  const ratio = COUNTED.find((r) => Math.abs(sharesAfter(had, r) - has) <= 1e-6 * Math.max(1, has));
  if (!ratio) return null;
  // Whole new shares for each old one can't be rounded away, so the price only has to
  // point the same way. Any other ratio might be a rounded one, so it has to agree closely.
  const moved = (last * ratio.num) / (close * ratio.den) - 1;
  return Math.abs(moved) <= (ratio.den === 1 ? 0.4 : 0.1) ? ratio : null;
}
