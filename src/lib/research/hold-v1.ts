import { trendStrength } from "@/lib/agent/baselines";
import { validateBars, type PriceBar } from "@/lib/indicators";
import { levels, screen } from "@/lib/screen/rules";
import { rng } from "./baseline";
import type { Series } from "./crosscheck";
import { exitOnBar } from "./simulate-exits";
import { pooledMean, quantile } from "./stats";
import { LEARN_V2, UNIVERSE_V2_VERSION } from "./universe";

// The hold test, exactly as pre-registered in docs/research/hold-v1-design.md:
// what to do with a stock that has hit neither its stop nor its target after 20
// trading days. It runs one pretend account per version, because holding ties up
// a place another stock could use, and an average per trade can't show that.
// Research only: nothing live reads this. Changing a number here after the run
// is tuning and needs a new note.

export const HOLD_V1 = Object.freeze({
  version: "hold-v1-design",
  from: "2021-12-20",
  /** Later bars are never used, so a rerun gives the same result. */
  through: "2026-12-18",
  /** Accounts per version, each on its own random list of stocks. */
  lists: 200,
  /** The watchlist's size. */
  listSize: 30,
  /** DEFAULT_LIMITS' maxSymbolsHeld, maxPositionBps and sameDayStopPct. */
  places: 3,
  share: 0.25,
  sameDayStopPct: 200,
  /** Per round trip, half on each side. */
  costBps: 20,
  /** The day the versions differ, counting the day of purchase as 1 (validation-v1's maxHoldingBars). */
  day: 20,
  /** Sessions before the first buy can be decided: the screen needs 50 bars. */
  warmup: 50,
  /** Daily differences are grouped in blocks this long, since trades overlap for weeks. */
  blockDays: 60,
  /**
   * Half-width of the range, in standard errors. 1.96 would be a 95% range if
   * the blocks showed all the luck. They don't, so it was widened on made-up markets only.
   */
  z: 2.75,
});

const YEAR = 252;

/** In a fixed order. The first is what the backtest does today, and what the others are compared with. */
export const VERSIONS = ["sell-at-20", "hold", "swap"] as const;
export type Version = (typeof VERSIONS)[number];
export type Challenger = Exclude<Version, "sell-at-20">;

export interface DaySignal {
  atr: number;
  /** How far the price is above its 50-day average, in its own usual daily moves. */
  strength: number;
  /** Passes trend-v1, so it can be bought at the next open. */
  passes: boolean;
}

/** One stock on the shared calendar: null on a day it has no bar, or no signal can be worked out. */
export interface Stock { symbol: string; bars: readonly (PriceBar | null)[]; signals: readonly (DaySignal | null)[] }

export interface AccountTrade {
  symbol: string;
  /** Positions in the calendar. */
  boughtDay: number;
  soldDay: number | null;
  entry: number;
  exit: number | null;
  outcome: "target" | "stop" | "time" | "swap" | "held";
  /** Trading days held, counting the day of purchase as 1. */
  bars: number;
  /** Money put in, cost included, and money that came back after cost. */
  paid: number;
  received: number | null;
}

export interface Account {
  /** The account's value at each close. It starts at 1. */
  value: number[];
  cash: number;
  trades: AccountTrade[];
  /** Total trading cost, as a share of the account's value when paid. */
  costs: number;
}

const dateKey = (b: PriceBar) => b.ts.toISOString().slice(0, 10);

/** trend-v1's result and the trend's strength on each bar, from that bar and earlier ones only. */
export function holdSignals(bars: readonly PriceBar[]): (DaySignal | null)[] {
  return bars.map((bar, i) => {
    const s = screen(bars.slice(0, i + 1));
    const strength = trendStrength({ price: bar.close, indicators: s.indicators });
    return strength === null || s.indicators.atr14 === null ? null : { atr: s.indicators.atr14, strength, passes: s.passed };
  });
}

/** Strongest first. An exact tie goes by symbol. */
const stronger = (a: { symbol: string; strength: number }, b: { symbol: string; strength: number }) =>
  b.strength - a.strength || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);

export interface AccountRules { places: number; share: number; sameDayStopPct: number | null; costBps: number; day: number }

interface Position extends AccountTrade { stock: Stock; units: number; stop: number; target: number; last: number }

/**
 * One pretend account over the whole calendar. Decisions are made at a close,
 * from that day and earlier ones, and carried out at the next open. A stock
 * sold today isn't picked from today's signal, as in the backtest.
 */
export function runAccount(stocks: readonly Stock[], days: number, version: Version, rules: AccountRules = HOLD_V1): Account {
  const side = rules.costBps / 2 / 10_000;
  const trades: AccountTrade[] = [], value: number[] = [];
  let cash = 1, worth = 1, costs = 0, open: Position[] = [];
  let buys: { stock: Stock; atr: number }[] = [];
  let swap: { out: Position; stock: Stock; atr: number } | null = null;

  const sell = (p: Position, d: number, price: number, outcome: AccountTrade["outcome"]) => {
    const gross = p.units * price;
    p.soldDay = d; p.exit = price; p.outcome = outcome; p.received = gross * (1 - side);
    cash += p.received;
    costs += (gross * side) / worth;
    open = open.filter((x) => x !== p);
  };
  /** The entry's levels at this open, or null when it can't be bought today. */
  const entryAt = (stock: Stock, atr: number, d: number) => {
    const bar = stock.bars[d];
    if (!bar) return null;
    const { stop, target } = levels(bar.open, atr);
    return stop > 0 ? { entry: bar.open, stop, target } : null;
  };
  const buy = (stock: Stock, at: { entry: number; stop: number; target: number }, d: number) => {
    const paid = Math.min(cash, rules.share * worth);
    if (!(paid > 0)) return;
    const p: Position = { stock, symbol: stock.symbol, boughtDay: d, soldDay: null, ...at, exit: null, outcome: "held", bars: 0,
      paid, received: null, units: (paid * (1 - side)) / at.entry, last: at.entry };
    cash -= paid;
    costs += (paid * side) / worth;
    open.push(p);
    trades.push(p);
  };

  for (let d = 0; d < days; d++) {
    // The open: a planned swap, then planned buys.
    if (swap) {
      const { out, stock, atr } = swap, bar = out.stock.bars[d], at = entryAt(stock, atr, d);
      if (bar && at) {
        out.bars++;
        // A gap past the stop or target is that exit, at the price it would have had anyway.
        if (bar.open <= out.stop) sell(out, d, bar.open, "stop");
        else if (bar.open >= out.target) sell(out, d, out.target, "target");
        else sell(out, d, bar.open, "swap");
        buy(stock, at, d);
      }
      swap = null;
    }
    for (const b of buys) {
      const at = entryAt(b.stock, b.atr, d);
      if (at) buy(b.stock, at, d);
    }
    buys = [];

    // The day: stops and targets, then the 20-day sale at the close.
    for (const p of [...open]) {
      const bar = p.stock.bars[d];
      if (!bar) continue;
      p.bars++;
      const sold = exitOnBar(bar, p, p.bars === 1, rules.sameDayStopPct);
      if (sold) sell(p, d, sold.price, sold.outcome);
      else if (version === "sell-at-20" && p.bars === rules.day) sell(p, d, bar.close, "time");
      else p.last = bar.close;
    }
    worth = cash + open.reduce((sum, p) => sum + p.units * p.last, 0);
    value.push(worth);

    // The close: what to do at the next open.
    const taken = new Set([...open.map((p) => p.symbol), ...trades.filter((t) => t.soldDay === d).map((t) => t.symbol)]);
    const waiting = stocks.flatMap((stock) => {
      const s = stock.signals[d];
      return s?.passes && !taken.has(stock.symbol) ? [{ stock, symbol: stock.symbol, ...s }] : [];
    }).sort(stronger);
    const free = rules.places - open.length;
    buys = waiting.slice(0, free);
    if (version === "swap" && free === 0 && waiting.length > 0) {
      const weakest = open.flatMap((p) => {
        const s = p.stock.signals[d];
        return p.bars >= rules.day && s ? [{ p, symbol: p.symbol, strength: s.strength }] : [];
      }).sort(stronger).at(-1);
      if (weakest && waiting[0].strength > weakest.strength) swap = { out: weakest.p, stock: waiting[0].stock, atr: waiting[0].atr };
    }
  }
  return {
    value, cash, costs,
    trades: trades.map(({ symbol, boughtDay, soldDay, entry, exit, outcome, bars, paid, received }) =>
      ({ symbol, boughtDay, soldDay, entry, exit, outcome, bars, paid, received })),
  };
}

/** `size` different positions out of `n`, drawn at random. Same seed, same list. */
export function drawList(n: number, size: number, seed: number): number[] {
  const draw = rng(seed), all = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(draw() * (n - i));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all.slice(0, size).sort((a, b) => a - b);
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Each day's change since the close before, from the first day a buy could happen. */
export function dailyReturns(value: readonly number[], warmup: number): number[] {
  return value.slice(warmup).map((v, i) => v / value[warmup + i - 1] - 1);
}

/** The largest fall from an earlier high, in percent (0 or less). */
export function worstDrop(value: readonly number[]): number {
  let high = -Infinity, worst = 0;
  for (const v of value) { high = Math.max(high, v); worst = Math.min(worst, v / high - 1); }
  return worst * 100;
}

export interface Comparison {
  id: Challenger;
  /** Yearly return ahead of selling at 20 days, in percentage points, and its range. */
  difference: number | null;
  low: number | null;
  high: number | null;
  blocks: number;
  earnedMore: boolean;
  aboveZero: boolean;
  passes: boolean;
}

/** Compares two versions' daily returns over the same days. A missing number fails its condition. */
export function compare(id: Challenger, own: readonly number[], base: readonly number[], z: number = HOLD_V1.z): Comparison {
  if (own.length !== base.length) throw new Error("The two versions must cover the same days.");
  const p = pooledMean(own.map((r, i) => ({ value: (r - base[i]) * YEAR * 100, cluster: String(Math.floor(i / HOLD_V1.blockDays)) })), z);
  const earnedMore = p.mean !== null && p.mean > 0, aboveZero = p.low !== null && p.low > 0;
  return { id, difference: p.mean, low: p.low, high: p.high, blocks: p.clusters, earnedMore, aboveZero, passes: earnedMore && aboveZero };
}

/** The passing version with the larger average gain, or null: the 20-day sale comes back. An exact tie goes to hold. */
export function chooseVersion(results: readonly Pick<Comparison, "id" | "difference" | "passes">[]): Challenger | null {
  const passed = results.filter((r) => r.passes && r.difference !== null)
    .sort((a, b) => b.difference! - a.difference! || (a.id === "hold" ? -1 : b.id === "hold" ? 1 : 0));
  return passed[0]?.id ?? null;
}

export interface VersionResult {
  id: Version;
  /** Yearly growth across the accounts, in percent: the average, and the 5th and 95th percentiles. */
  yearly: { mean: number | null; low: number | null; high: number | null };
  /** The middle account's worst fall from an earlier high, in percent. */
  worstDrop: number | null;
  tradesPerYear: number | null;
  swapsPerYear: number | null;
  /** Average trading days held, for trades that were sold. */
  daysHeld: number | null;
  /** Trading cost a year, as a percent of the account. */
  costPerYear: number | null;
  exits: Record<AccountTrade["outcome"], number>;
  /** Average return in each calendar year, in percent. */
  years: { year: string; mean: number }[];
}

export interface HoldReport {
  check: string;
  universe: string;
  firstDay: string | null;
  lastDay: string | null;
  days: number;
  lists: number;
  symbols: { used: string[]; short: { symbol: string; bars: number }[] };
  versions: VersionResult[];
  /** SPY held over the same days, for reading only. */
  spy: { yearly: number | null; worstDrop: number; years: { year: string; mean: number }[] };
  comparisons: Comparison[];
  /** What Dawn should do at day 20, or null: neither passed, so the 20-day sale comes back. */
  chosen: Challenger | null;
}

const yearlyGrowth = (growth: number, days: number) => (days > 0 ? (growth ** (YEAR / days) - 1) * 100 : null);

/** The compounded return within each calendar year, in percent. */
function byYear(returns: readonly number[], years: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  returns.forEach((r, i) => out.set(years[i], (out.get(years[i]) ?? 1) * (1 + r)));
  return new Map([...out].map(([y, g]) => [y, (g - 1) * 100]));
}

export interface Prepared { calendar: readonly string[]; stocks: readonly Stock[] }

/** Puts every stock on one calendar: each date any of them, or SPY, has a bar. */
export function prepare(series: readonly Series[], spy: readonly PriceBar[], signals = holdSignals): Prepared {
  const calendar = [...new Set([spy, ...series.map((s) => s.bars)].flatMap((bars) => bars.map(dateKey)))].sort();
  const at = new Map(calendar.map((d, i) => [d, i]));
  return {
    calendar,
    stocks: series.map((s) => {
      const bars: (PriceBar | null)[] = calendar.map(() => null), own: (DaySignal | null)[] = calendar.map(() => null);
      const found = signals(s.bars);
      s.bars.forEach((b, i) => { const d = at.get(dateKey(b))!; bars[d] = b; own[d] = found[i]; });
      return { symbol: s.symbol, bars, signals: own };
    }),
  };
}

/** Runs every version on the same random lists. */
export function runVersions({ calendar, stocks }: Prepared, lists: number) {
  const days = calendar.length;
  const drawn = Array.from({ length: lists }, (_, k) => drawList(stocks.length, HOLD_V1.listSize, k + 1).map((i) => stocks[i]));
  return VERSIONS.map((id) => {
    const accounts = drawn.map((list) => runAccount(list, days, id));
    const returns = accounts.map((a) => dailyReturns(a.value, HOLD_V1.warmup));
    const average = (returns[0] ?? []).map((_, d) => returns.reduce((sum, r) => sum + r[d], 0) / returns.length);
    return { id, accounts, returns, average };
  });
}

/**
 * Runs the test. `series` must be learn-group symbols only. A stock with no
 * stored prices is an error, because a run on part of the group would be an
 * early look. One listed late joins once it has 50 bars; one with too few to
 * ever signal is listed as short.
 */
export function runHoldDesign(series: readonly Series[], spy: readonly PriceBar[], lists: number = HOLD_V1.lists): HoldReport {
  if (!Number.isInteger(lists) || lists < 1) throw new Error("Lists must be a positive integer.");
  const outside = series.filter((s) => !LEARN_V2.includes(s.symbol)).map((s) => s.symbol);
  if (outside.length) throw new Error(`Not in the learn group: ${outside.join(", ")}. The test may only see the learn group.`);
  if (new Set(series.map((s) => s.symbol)).size !== series.length) throw new Error("A symbol appears twice.");
  if (series.length < HOLD_V1.listSize) throw new Error(`The test needs at least ${HOLD_V1.listSize} stocks.`);

  const inside = (bars: readonly PriceBar[]) => bars.filter((b) => dateKey(b) >= HOLD_V1.from && dateKey(b) <= HOLD_V1.through);
  const benchmark = inside(spy);
  const own = series.map((s) => ({ symbol: s.symbol, bars: inside(s.bars) })).sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
  const missing = [...own.filter((s) => s.bars.length === 0).map((s) => s.symbol), ...(benchmark.length ? [] : ["SPY"])];
  if (missing.length) throw new Error(`No stored prices for: ${missing.join(", ")}. Run npm run research:fetch first.`);
  for (const bars of [benchmark, ...own.map((s) => s.bars)]) validateBars(bars);

  const prepared = prepare(own, benchmark);
  const { calendar } = prepared, measured = calendar.slice(HOLD_V1.warmup), days = measured.length;
  if (days < 1) throw new Error("Not enough days to test.");
  const years = measured.map((d) => d.slice(0, 4)), span = days / YEAR;
  const runs = runVersions(prepared, lists);

  const versions = runs.map(({ id, accounts, returns }): VersionResult => {
    const growth = accounts.map((a) => yearlyGrowth(a.value.at(-1)!, days)!);
    const trades = accounts.flatMap((a) => a.trades), sold = trades.filter((t) => t.soldDay !== null);
    const exits = { target: 0, stop: 0, time: 0, swap: 0, held: 0 };
    for (const t of trades) exits[t.outcome]++;
    const perYear = (n: number) => n / lists / span;
    const each = returns.map((r) => byYear(r, years));
    return {
      id, exits,
      yearly: { mean: mean(growth), low: quantile(growth, 0.05), high: quantile(growth, 0.95) },
      worstDrop: quantile(accounts.map((a) => worstDrop(a.value)), 0.5),
      tradesPerYear: perYear(trades.length), swapsPerYear: perYear(exits.swap),
      daysHeld: mean(sold.map((t) => t.bars)),
      costPerYear: perYear(accounts.reduce((sum, a) => sum + a.costs, 0)) * 100,
      years: [...new Set(years)].map((year) => ({ year, mean: mean(each.map((m) => m.get(year)!))! })),
    };
  });

  // SPY's last known close on each day, so a missing day counts as no change.
  const closes = new Map(benchmark.map((b) => [dateKey(b), b.close]));
  let last = benchmark[0].close;
  const spyValue = calendar.map((d) => (last = closes.get(d) ?? last));
  const spyReturns = dailyReturns(spyValue, HOLD_V1.warmup);

  const base = runs[0].average;
  const comparisons = runs.slice(1).map((r) => compare(r.id as Challenger, r.average, base));
  return {
    check: HOLD_V1.version, universe: `${UNIVERSE_V2_VERSION} learn group`, firstDay: measured[0], lastDay: measured.at(-1)!, days, lists,
    symbols: { used: own.map((s) => s.symbol), short: own.filter((s) => s.bars.length < HOLD_V1.warmup).map((s) => ({ symbol: s.symbol, bars: s.bars.length })) },
    versions, comparisons, chosen: chooseVersion(comparisons),
    spy: {
      yearly: yearlyGrowth(spyValue.at(-1)! / spyValue[HOLD_V1.warmup - 1], days), worstDrop: worstDrop(spyValue.slice(HOLD_V1.warmup - 1)),
      years: [...byYear(spyReturns, years)].map(([year, m]) => ({ year, mean: m })),
    },
  };
}
