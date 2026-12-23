import { validateBars, type PriceBar } from "@/lib/indicators";
import { levels } from "@/lib/screen/rules";
import type { Series } from "./crosscheck";
import { dailyReturns, drawList, holdSignals, prepare, worstDrop, type DaySignal, type Prepared, type Stock } from "./hold-v1";
import { pooledMean, quantile } from "./stats";
import { LOOKBACK, signalsFor } from "./trend-v2";
import { LEARN_V2, UNIVERSE_V2_VERSION } from "./universe";

// The exit test, exactly as pre-registered in docs/research/exit-v1-design.md:
// the same buys with different ways of getting out. Like the hold test, it runs
// one pretend account per exit, because holding ties up a place another stock
// could use. Research only: nothing live reads this. Changing a number here
// after the run is tuning and needs a new note.

export const EXIT_V1 = Object.freeze({
  version: "exit-v1-design",
  from: "2021-12-20",
  /** Later bars are never used, so a rerun gives the same result. */
  through: "2026-12-18",
  /** Accounts per exit, each on its own random list of stocks. */
  lists: 200,
  listSize: 30,
  /** DEFAULT_LIMITS' maxSymbolsHeld, maxPositionBps and sameDayStopPct. */
  places: 3,
  share: 0.25,
  sameDayStopPct: 200,
  /** Per round trip, half on each side. */
  costBps: 20,
  /** Sessions before the first buy can be decided: the screen needs 50 bars. */
  warmup: 50,
  /** Daily differences are grouped in blocks this long, since trades overlap for weeks. */
  blockDays: 60,
  /** Half-width of the range, in standard errors. Set on made-up markets only. */
  z: 2.25,
  /**
   * How far ahead, in points a year, the low end of the range must be. Daily
   * prices flatter trailing stops and loss limits by up to this much, measured
   * on made-up markets where the order of each day's moves is known.
   */
  headStart: 3,
  /** In the strict reading, how much worse every stop sale's price is, in basis points. */
  strictBps: 25,
  /** "A large loss" in the report: past the 10% limit, with room for a gap. */
  largeLoss: 0.12,
  /** How long after a trailing stop the report looks for a new high. */
  recoverDays: 21,
});

export interface ExitRule {
  /** Dawn's own stop and target, from the stock's usual daily move. */
  dawn?: boolean;
  /** Sells at this loss from the purchase price. */
  limit?: number;
  /** A stop this far under the highest price since the purchase... */
  trail?: number;
  /** ...set once that high is this far above the purchase price. */
  setAt?: number;
  /** Sold at the close of this day, counting the day of purchase as 1. */
  maxDays: number;
}

/** In a fixed order, which also settles an exact tie. The first is what the others are compared with. */
export const EXIT_RULES = Object.freeze({
  dawn: Object.freeze({ dawn: true, maxDays: 20 }),
  yours: Object.freeze({ trail: 0.05, setAt: 0.1, maxDays: 63 }),
  "yours+limit": Object.freeze({ trail: 0.05, setAt: 0.1, limit: 0.1, maxDays: 63 }),
  "trail-10": Object.freeze({ trail: 0.1, setAt: 0, maxDays: 63 }),
  "hold-63": Object.freeze({ maxDays: 63 }),
}) satisfies Readonly<Record<string, Readonly<ExitRule>>>;
export type ExitId = keyof typeof EXIT_RULES;
export const EXIT_IDS = Object.freeze(Object.keys(EXIT_RULES) as ExitId[]);

/** The three that can pass. `hold-63` is only shown. */
export const CHALLENGERS = Object.freeze(["yours", "yours+limit", "trail-10"] as const);
export type ExitChallenger = (typeof CHALLENGERS)[number];

/**
 * A daily price doesn't say whether the high or the low came first. `main` sells
 * at a stop raised that same day only when the close proves it was hit, and it
 * decides the result. `strict` sells whenever it could have been hit and gets a
 * worse price at every stop. It's far too hard on trailing stops in jumpy
 * markets, so it's shown as a warning only.
 */
export type Reading = "main" | "strict";

export type Outcome = "stop" | "trail" | "target" | "time";
interface Held { entry: number; stop: number; target: number; high: number; trailing: boolean; days: number }

/** Prices a hair under a level because of rounding still count as reaching it. */
const reached = (price: number, level: number) => price >= level * (1 - 1e-12);

/** A new position's levels, or null when the stop can't be placed (Dawn wouldn't buy). A stop of 0 means none. */
export function openAt(entry: number, atr: number, rule: ExitRule): Held | null {
  const own = levels(entry, atr);
  if (!(own.stop > 0)) return null; // the same buys for every exit
  const trailing = rule.trail !== undefined && rule.setAt === 0;
  const stop = rule.dawn ? own.stop : Math.max(rule.limit === undefined ? 0 : entry * (1 - rule.limit), trailing ? entry * (1 - rule.trail!) : 0);
  return { entry, stop, target: rule.dawn ? own.target : Infinity, high: entry, trailing, days: 0 };
}

/**
 * One day of a held position: where it sells, or null. It updates the highest
 * price and the trailing stop. A stop comes before a target on the same day, and
 * a gap past either fills at the open.
 */
export function exitDay(b: PriceBar, p: Held, rule: ExitRule, reading: Reading, sameDayStopPct: number = EXIT_V1.sameDayStopPct): { price: number; outcome: Outcome } | null {
  p.days++;
  const at = (price: number): { price: number; outcome: Outcome } =>
    ({ price: reading === "strict" ? price * (1 - EXIT_V1.strictBps / 10_000) : price, outcome: p.trailing ? "trail" : "stop" });
  const firstDay = p.days === 1;
  if (firstDay) {
    // Dawn avoids day trades: only a severe loss sells on the day of purchase. With no stop, that's below zero.
    const severe = p.entry - (p.entry - p.stop) * (sameDayStopPct / 100);
    if (b.low <= severe) return { ...at(severe), outcome: "stop" };
  } else {
    if (b.open <= p.stop) return at(b.open);
    if (b.open >= p.target) return { price: b.open, outcome: "target" };
    if (b.low <= p.stop) return at(p.stop);
    if (b.high >= p.target) return { price: p.target, outcome: "target" };
  }
  p.high = Math.max(p.high, b.high);
  if (rule.trail !== undefined && reached(p.high, p.entry * (1 + rule.setAt!))) {
    p.trailing = true;
    p.stop = Math.max(p.stop, p.high * (1 - rule.trail));
    if (!firstDay && (reading === "strict" ? b.low : b.close) <= p.stop) return at(p.stop);
  }
  return p.days >= rule.maxDays ? { price: b.close, outcome: "time" } : null;
}

export interface ExitTrade {
  symbol: string;
  /** Positions in the calendar. */
  boughtDay: number;
  soldDay: number | null;
  entry: number;
  exit: number | null;
  outcome: Outcome | "held";
  /** Trading days held, counting the day of purchase as 1. */
  days: number;
  /** The highest price while held. */
  high: number;
  /** The stock's usual daily move when bought, as a share of its price. */
  jumpy: number;
}

export interface ExitAccount { value: number[]; cash: number; trades: ExitTrade[]; costs: number; /** Each day's share of the account in stocks. */ invested: number[] }
export interface ExitOptions { reading: Reading; costBps: number }

/**
 * One pretend account over the whole calendar. Decisions are made at a close,
 * from that day and earlier ones, and bought at the next open, strongest first.
 * A stock sold today isn't picked from today's signal, as in the hold test.
 */
export function runExitAccount(stocks: readonly Stock[], days: number, rule: ExitRule, { reading, costBps }: ExitOptions): ExitAccount {
  const side = costBps / 2 / 10_000;
  const trades: ExitTrade[] = [], value: number[] = [], invested: number[] = [];
  let cash = 1, worth = 1, costs = 0;
  let open: { stock: Stock; trade: ExitTrade; held: Held; units: number; last: number }[] = [];
  let buys: { stock: Stock; atr: number }[] = [];

  for (let d = 0; d < days; d++) {
    for (const { stock, atr } of buys) {
      const bar = stock.bars[d], held = bar && openAt(bar.open, atr, rule), paid = Math.min(cash, EXIT_V1.share * worth);
      if (!bar || !held || !(paid > 0)) continue;
      const trade: ExitTrade = { symbol: stock.symbol, boughtDay: d, soldDay: null, entry: bar.open, exit: null, outcome: "held", days: 0, high: bar.open, jumpy: atr / bar.open };
      cash -= paid;
      costs += (paid * side) / worth;
      open.push({ stock, trade, held, units: (paid * (1 - side)) / bar.open, last: bar.open });
      trades.push(trade);
    }

    const sold = new Set<string>();
    for (const p of open) {
      const bar = p.stock.bars[d];
      if (!bar) continue;
      const sale = exitDay(bar, p.held, rule, reading);
      p.trade.days = p.held.days; p.trade.high = p.held.high;
      if (!sale) { p.last = bar.close; continue; }
      const gross = p.units * sale.price;
      Object.assign(p.trade, { soldDay: d, exit: sale.price, outcome: sale.outcome });
      cash += gross * (1 - side);
      costs += (gross * side) / worth;
      sold.add(p.stock.symbol);
    }
    open = open.filter((p) => p.trade.soldDay === null);
    worth = cash + open.reduce((sum, p) => sum + p.units * p.last, 0);
    value.push(worth);
    invested.push(1 - cash / worth);

    const free = EXIT_V1.places - open.length;
    buys = free === 0 ? [] : stocks.flatMap((stock) => {
      const s = stock.signals[d];
      return s?.passes && !sold.has(stock.symbol) && !open.some((p) => p.stock === stock) ? [{ stock, ...s }] : [];
    }).sort((a, b) => b.strength - a.strength || (a.stock.symbol < b.stock.symbol ? -1 : 1)).slice(0, free);
  }
  return { value, cash, costs, trades, invested };
}

const YEAR = 252;
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export interface Difference {
  /** Yearly return ahead of the other exit, in percentage points, and its range. */
  difference: number | null;
  low: number | null;
  high: number | null;
  blocks: number;
}

/** Compares two exits' daily returns over the same days. */
export function difference(own: readonly number[], base: readonly number[], z: number = EXIT_V1.z): Difference {
  if (own.length !== base.length) throw new Error("The two exits must cover the same days.");
  const p = pooledMean(own.map((r, i) => ({ value: (r - base[i]) * YEAR * 100, cluster: String(Math.floor(i / EXIT_V1.blockDays)) })), z);
  return { difference: p.mean, low: p.low, high: p.high, blocks: p.clusters };
}

export interface ExitComparison {
  id: ExitChallenger;
  main: Difference;
  strict: Difference;
  passes: boolean;
  /** Whether it's ahead in the strict reading too. Doesn't decide: a pass without it depends on the order of moves within a day. */
  strictAgrees: boolean;
}

const above = (d: Difference, bar: number) => d.difference !== null && d.low !== null && d.low > bar;

/** Passes when the low end of the main range is past the head start. A missing number fails. */
export const compareExit = (id: ExitChallenger, main: Difference, strict: Difference): ExitComparison =>
  ({ id, main, strict, passes: above(main, EXIT_V1.headStart), strictAgrees: above(strict, 0) });

/** The passing exit with the largest gain in the main reading, or null: Dawn's exits stay. An exact tie goes by the fixed order. */
export function chooseExit(results: readonly ExitComparison[]): ExitChallenger | null {
  const passed = results.filter((r) => r.passes)
    .sort((a, b) => b.main.difference! - a.main.difference! || CHALLENGERS.indexOf(a.id) - CHALLENGERS.indexOf(b.id));
  return passed[0]?.id ?? null;
}

/** Every exit's accounts on the same random lists, and each day's average return across them. */
export function runExits({ calendar, stocks }: Prepared, lists: number, options: ExitOptions, warmup: number = EXIT_V1.warmup, ids: readonly ExitId[] = EXIT_IDS) {
  const drawn = Array.from({ length: lists }, (_, k) => drawList(stocks.length, EXIT_V1.listSize, k + 1).map((i) => stocks[i]));
  return new Map(ids.map((id) => {
    const accounts = drawn.map((list) => runExitAccount(list, calendar.length, EXIT_RULES[id], options));
    const returns = accounts.map((a) => dailyReturns(a.value, warmup));
    return [id, { accounts, returns, average: (returns[0] ?? []).map((_, d) => returns.reduce((sum, r) => sum + r[d], 0) / returns.length) }] as const;
  }));
}

/** The three comparisons that decide. */
export function judgeExits(prepared: Prepared, lists: number, costBps: number = EXIT_V1.costBps, z: number = EXIT_V1.z): ExitComparison[] {
  const ids = ["dawn", ...CHALLENGERS] as const;
  const [main, strict] = (["main", "strict"] as const).map((reading) => runExits(prepared, lists, { reading, costBps }, EXIT_V1.warmup, ids));
  const against = (runs: typeof main, id: ExitChallenger) => difference(runs.get(id)!.average, runs.get("dawn")!.average, z);
  return CHALLENGERS.map((id) => compareExit(id, against(main, id), against(strict, id)));
}

/** The same buys as `holdSignals`, but only after a drop in a stock above its 200-day average (trend-v2's `dip`). */
export function dipSignals(bars: readonly PriceBar[], spy: readonly PriceBar[]): (DaySignal | null)[] {
  const dips = signalsFor(bars, spy);
  return holdSignals(bars).map((s, i) => s && { ...s, passes: dips[i]?.ideas.dip ?? false });
}

export interface TradeGroup {
  trades: number;
  /** Average result of a sold trade before cost, in percent. */
  result: number | null;
  /** Of trades sold by a trailing stop: how many were back above their earlier high within `recoverDays`, in percent. */
  recovered: number | null;
}

export interface ExitResult {
  id: ExitId;
  /** Yearly growth across the accounts, in percent: the average, and the 5th and 95th percentiles. */
  yearly: { mean: number | null; low: number | null; high: number | null };
  /** The average with no trading cost at all. */
  beforeCost: number | null;
  strict: number | null;
  /** The middle account's worst fall from an earlier high, in percent. */
  worstDrop: number | null;
  tradesPerYear: number;
  daysHeld: number | null;
  /** Average share of the account in stocks, in percent. */
  invested: number;
  /** Counted once per stock and day of purchase, however many accounts made the trade. */
  trades: { sold: number; ended: Record<ExitTrade["outcome"], number>; worst: number | null; largeLosses: number | null; all: TradeGroup; calm: TradeGroup; jumpy: TradeGroup };
  years: { year: string; mean: number }[];
}

export interface BuySide {
  /** What it buys. Only the first decides. */
  buys: "strongest" | "dips";
  firstDay: string;
  days: number;
  exits: ExitResult[];
  /** `yours+limit` against `yours`, for reading only. */
  limitAdds: Difference;
  comparisons: ExitComparison[];
}

export interface ExitReport {
  check: string;
  universe: string;
  lastDay: string;
  lists: number;
  symbols: { used: string[]; short: { symbol: string; bars: number }[] };
  strongest: BuySide;
  dips: BuySide | null;
  spy: { yearly: number | null; worstDrop: number; years: { year: string; mean: number }[] };
  /** From `strongest` only. Null: none passed, so Dawn's exits stay. */
  chosen: ExitChallenger | null;
}

const yearlyGrowth = (growth: number, days: number) => (growth ** (YEAR / days) - 1) * 100;

/** The compounded return within each calendar year, in percent. */
function byYear(returns: readonly number[], years: readonly string[]): { year: string; mean: number }[] {
  const out = new Map<string, number>();
  returns.forEach((r, i) => out.set(years[i], (out.get(years[i]) ?? 1) * (1 + r)));
  return [...out].map(([year, g]) => ({ year, mean: (g - 1) * 100 }));
}

function group(trades: readonly ExitTrade[], bars: ReadonlyMap<string, Stock["bars"]>): TradeGroup {
  const back = trades.filter((t) => t.outcome === "trail").flatMap((t) => {
    const after = bars.get(t.symbol)!.slice(t.soldDay! + 1, t.soldDay! + 1 + EXIT_V1.recoverDays);
    return after.length < EXIT_V1.recoverDays ? [] : [after.some((b) => b !== null && b.high > t.high) ? 100 : 0];
  });
  return { trades: trades.length, result: mean(trades.map((t) => (t.exit! / t.entry - 1) * 100)), recovered: mean(back) };
}

/** Everything the report says about one way of buying. */
export function measureExits(prepared: Prepared, lists: number, buys: BuySide["buys"], warmup: number): BuySide {
  const { calendar, stocks } = prepared, measured = calendar.slice(warmup), years = measured.map((d) => d.slice(0, 4)), days = measured.length;
  const runs = runExits(prepared, lists, { reading: "main", costBps: EXIT_V1.costBps }, warmup);
  const strict = runExits(prepared, lists, { reading: "strict", costBps: EXIT_V1.costBps }, warmup);
  const free = runExits(prepared, lists, { reading: "main", costBps: 0 }, warmup);
  const bars = new Map(stocks.map((s) => [s.symbol, s.bars]));
  const growth = (accounts: readonly ExitAccount[]) => accounts.map((a) => yearlyGrowth(a.value.at(-1)! / a.value[warmup - 1], days));
  // Half of Dawn's trades are in calmer stocks than this and half in jumpier ones.
  const unique = (id: ExitId) => [...new Map(runs.get(id)!.accounts.flatMap((a) => a.trades).map((t) => [`${t.symbol} ${t.boughtDay}`, t])).values()];
  const middle = quantile(unique("dawn").map((t) => t.jumpy), 0.5) ?? 0;

  return {
    buys, days, firstDay: measured[0],
    comparisons: CHALLENGERS.map((id) => compareExit(id, difference(runs.get(id)!.average, runs.get("dawn")!.average), difference(strict.get(id)!.average, strict.get("dawn")!.average))),
    limitAdds: difference(runs.get("yours+limit")!.average, runs.get("yours")!.average),
    exits: EXIT_IDS.map((id) => {
      const { accounts, returns } = runs.get(id)!, own = growth(accounts), all = accounts.flatMap((a) => a.trades), once = unique(id);
      const sold = once.filter((t) => t.exit !== null), results = sold.map((t) => t.exit! / t.entry - 1);
      const ended = { stop: 0, trail: 0, target: 0, time: 0, held: 0 };
      for (const t of once) ended[t.outcome]++;
      return {
        id, yearly: { mean: mean(own), low: quantile(own, 0.05), high: quantile(own, 0.95) },
        beforeCost: mean(growth(free.get(id)!.accounts)), strict: mean(growth(strict.get(id)!.accounts)),
        worstDrop: quantile(accounts.map((a) => worstDrop(a.value.slice(warmup - 1))), 0.5),
        tradesPerYear: all.length / lists / (days / YEAR), daysHeld: mean(all.filter((t) => t.exit !== null).map((t) => t.days)),
        invested: mean(accounts.map((a) => mean(a.invested.slice(warmup))!))! * 100,
        trades: {
          sold: sold.length, ended, worst: results.length ? results.reduce((a, b) => Math.min(a, b)) * 100 : null,
          largeLosses: mean(results.map((r) => (r < -EXIT_V1.largeLoss ? 100 : 0))),
          all: group(sold, bars), calm: group(sold.filter((t) => t.jumpy < middle), bars), jumpy: group(sold.filter((t) => t.jumpy >= middle), bars),
        },
        years: [...new Set(years)].map((year, i) => ({ year, mean: mean(returns.map((r) => byYear(r, years)[i].mean))! })),
      };
    }),
  };
}

const dateKey = (b: PriceBar) => b.ts.toISOString().slice(0, 10);

/**
 * Runs the test. `series` must be learn-group symbols only, and a stock with no
 * stored prices is an error, because a run on part of the group would be an early look.
 */
export function runExitDesign(series: readonly Series[], spy: readonly PriceBar[], lists: number = EXIT_V1.lists): ExitReport {
  if (!Number.isInteger(lists) || lists < 1) throw new Error("Lists must be a positive integer.");
  const outside = series.filter((s) => !LEARN_V2.includes(s.symbol)).map((s) => s.symbol);
  if (outside.length) throw new Error(`Not in the learn group: ${outside.join(", ")}. The test may only see the learn group.`);
  if (new Set(series.map((s) => s.symbol)).size !== series.length) throw new Error("A symbol appears twice.");
  if (series.length < EXIT_V1.listSize) throw new Error(`The test needs at least ${EXIT_V1.listSize} stocks.`);

  const inside = (bars: readonly PriceBar[]) => bars.filter((b) => dateKey(b) >= EXIT_V1.from && dateKey(b) <= EXIT_V1.through);
  const benchmark = inside(spy);
  const own = series.map((s) => ({ symbol: s.symbol, bars: inside(s.bars) })).sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
  const missing = [...own.filter((s) => s.bars.length === 0).map((s) => s.symbol), ...(benchmark.length ? [] : ["SPY"])];
  if (missing.length) throw new Error(`No stored prices for: ${missing.join(", ")}. Run npm run research:fetch first.`);
  for (const bars of [benchmark, ...own.map((s) => s.bars)]) validateBars(bars);

  const prepared = prepare(own, benchmark), { calendar } = prepared;
  if (calendar.length <= EXIT_V1.warmup) throw new Error("Not enough days to test.");
  const strongest = measureExits(prepared, lists, "strongest", EXIT_V1.warmup);
  // A dip needs a year of prices first, so that comparison starts later.
  const dips = calendar.length > LOOKBACK + 1 ? measureExits(prepare(own, benchmark, (bars) => dipSignals(bars, benchmark)), lists, "dips", LOOKBACK + 1) : null;

  // SPY's last known close on each day, so a missing day counts as no change.
  const closes = new Map(benchmark.map((b) => [dateKey(b), b.close]));
  let last = benchmark[0].close;
  const held = calendar.map((d) => (last = closes.get(d) ?? last)).slice(EXIT_V1.warmup - 1);
  return {
    check: EXIT_V1.version, universe: `${UNIVERSE_V2_VERSION} learn group`, lastDay: calendar.at(-1)!, lists,
    symbols: { used: own.map((s) => s.symbol), short: own.filter((s) => s.bars.length < EXIT_V1.warmup).map((s) => ({ symbol: s.symbol, bars: s.bars.length })) },
    strongest, dips, chosen: chooseExit(strongest.comparisons),
    spy: {
      yearly: yearlyGrowth(held.at(-1)! / held[0], held.length - 1), worstDrop: worstDrop(held),
      years: byYear(dailyReturns(held, 1), calendar.slice(EXIT_V1.warmup).map((d) => d.slice(0, 4))),
    },
  };
}
