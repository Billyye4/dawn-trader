import type { PrismaClient } from "@/generated/prisma/client";
import { answerDay } from "@/lib/approvals/expiry";
import { atr, type PriceBar } from "@/lib/indicators";
import { pooledMean, t95 } from "@/lib/research/stats";
import { etParts } from "@/lib/worker/schedule";
import { PICKS_V1, type Reason, type SaleReason } from "./policy";
import { BEFORE_DAYS, maybeSplit } from "./prices";

// How your own picks did, exactly as docs/research/my-picks.md fixed before the
// first one. A pick starts at the close of the day it's logged (the next
// trading day's, if logged after the close), like a practice answer. SPY's daily
// prices are the calendar, and a missing price leaves a score waiting: it's
// never filled in with a guess.

export interface PriceDay extends PriceBar { fetchedAt: Date }

export interface PickRow {
  id: number;
  symbol: string;
  reason: string;
  note: string;
  bought: boolean;
  watched: unknown;
  createdAt: Date;
  withdrawnAt: Date | null;
  soldAt: Date | null;
  saleReason: string | null;
}

/** Percentage points ahead of SPY, and of the similar stocks' average. Null while waiting for prices. */
export interface Excess { spy: number | null; similar: number | null }

export interface ScoredPick extends Omit<PickRow, "reason" | "saleReason" | "watched"> {
  reason: Reason;
  saleReason: SaleReason | null;
  /** The ET date scoring starts on. */
  startDay: string;
  /** Its place on SPY's calendar, or null before that day's close is stored. */
  start: number | null;
  /** Completed trading days since then. */
  elapsed: number | null;
  /** The watched stocks that moved about as much, or null when they can't be worked out. */
  similarTo: string[] | null;
  month: Excess;
  quarter: Excess;
  /** From the pick to its sale, against SPY. Null when not sold, or sold the day it started. */
  held: number | null;
  /** The month after the sale, against SPY. Below zero, selling was the better choice. */
  afterSale: number | null;
}

const dateOf = (ts: Date) => ts.toISOString().slice(0, 10);

/** Completed daily prices, laid out on SPY's calendar. */
export class Prices {
  readonly calendar: string[];
  private readonly place: Map<string, number>;
  private readonly bars = new Map<string, (PriceDay | undefined)[]>();

  constructor(benchmark: string, series: ReadonlyMap<string, readonly PriceDay[]>) {
    this.calendar = (series.get(benchmark) ?? []).map((b) => dateOf(b.ts));
    this.place = new Map(this.calendar.map((d, i) => [d, i]));
    for (const [symbol, list] of series) {
      const row = new Array<PriceDay | undefined>(this.calendar.length).fill(undefined);
      for (const b of list) { const i = this.place.get(dateOf(b.ts)); if (i !== undefined) row[i] = b; }
      this.bars.set(symbol, row);
    }
  }

  at(day: string): number | null { return this.place.get(day) ?? null; }

  /** Percent change between two closes, or null when either is missing or a split may lie between them. */
  change(symbol: string, from: number, to: number): number | null {
    const row = this.bars.get(symbol), a = row?.[from], b = row?.[to];
    if (!row || !a || !b || !(a.close > 0)) return null;
    let last = a;
    for (let i = from + 1; i <= to; i++) {
      const bar = row[i];
      if (!bar) continue;
      if (maybeSplit(last, bar)) return null;
      last = bar;
    }
    return (b.close / a.close - 1) * 100;
  }

  /** A stock's usual daily move as a share of its price, from the days before `start` only. */
  dailyMove(symbol: string, start: number): number | null {
    const row = this.bars.get(symbol)?.slice(Math.max(0, start - PICKS_V1.historyBars), start);
    const known = row?.filter((b): b is PriceDay => b !== undefined) ?? [];
    if (known.length < 15 || row?.at(-1) === undefined) return null;
    if (known.some((b, i) => i > 0 && maybeSplit(known[i - 1], b))) return null;
    const move = atr(known);
    return move !== null && move > 0 ? move / known.at(-1)!.close : null;
  }
}

/** The watched stocks whose usual daily move was closest to the pick's. An exact tie goes by symbol. */
export function similarStocks(prices: Prices, symbol: string, watched: readonly string[], start: number): string[] | null {
  const own = prices.dailyMove(symbol, start);
  if (own === null) return null;
  const near = [...new Set(watched)].filter((s) => s !== symbol && s !== PICKS_V1.benchmark)
    .flatMap((s) => { const move = prices.dailyMove(s, start); return move === null ? [] : [{ s, gap: Math.abs(move - own) }]; })
    .sort((a, b) => a.gap - b.gap || (a.s < b.s ? -1 : 1))
    .slice(0, PICKS_V1.similar).map((x) => x.s);
  return near.length === PICKS_V1.similar ? near.sort() : null;
}

const WAITING: Excess = { spy: null, similar: null };

export function scorePick(pick: PickRow, prices: Prices, benchmark: string): ScoredPick {
  const { watched, ...own } = pick;
  const startDay = answerDay(pick.createdAt), start = prices.at(startDay);
  const base = { ...own, reason: pick.reason as Reason, saleReason: pick.saleReason as SaleReason | null, startDay, start, elapsed: start === null ? null : prices.calendar.length - 1 - start };
  if (start === null || pick.withdrawnAt) return { ...base, similarTo: null, month: WAITING, quarter: WAITING, held: null, afterSale: null };

  const similarTo = similarStocks(prices, pick.symbol, Array.isArray(watched) ? watched.filter((s): s is string => typeof s === "string") : [], start);
  const excess = (from: number, days: number): Excess => {
    const stock = prices.change(pick.symbol, from, from + days), spy = prices.change(benchmark, from, from + days);
    if (stock === null || spy === null) return WAITING;
    const others = similarTo?.map((s) => prices.change(s, from, from + days)) ?? [];
    const known = others.filter((x): x is number => x !== null);
    return { spy: stock - spy, similar: similarTo && known.length === similarTo.length ? stock - known.reduce((a, b) => a + b, 0) / known.length : null };
  };
  const sale = pick.soldAt ? prices.at(answerDay(pick.soldAt)) : null;
  return {
    ...base, similarTo, month: excess(start, PICKS_V1.days), quarter: excess(start, PICKS_V1.longDays),
    held: sale !== null && sale > start ? excess(start, sale - start).spy : null,
    afterSale: sale !== null ? excess(sale, PICKS_V1.days).spy : null,
  };
}

/** One pick as the verdict sees it. `start` is its place on SPY's calendar. */
export interface JudgedRow { symbol: string; start: number; startDay: string; endDay: string; spy: number; similar: number }

export type Verdict = "collecting" | "not-enough" | "pass" | "fail";
export interface Judgement {
  verdict: Verdict;
  picks: number;
  days: number;
  /** How many stretches of 21 trading days those picks started in. */
  stretches: number;
  /** The day the count was complete, or the deadline. Later picks never change the verdict. */
  judgedOn: string | null;
  meanSpy: number | null;
  meanSimilar: number | null;
  low: number | null;
  high: number | null;
  aboveSpy: boolean;
  aboveSimilar: boolean;
  lowAboveZero: boolean;
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** The published verdict. Judged once: on the first day there are enough picks, or at the deadline. `today` is the ET date. */
export function judge(all: readonly JudgedRow[], today: string): Judgement {
  // The same stock starting on the same day counts once, as with practice answers.
  const rows = [...new Map(all.map((r) => [`${r.symbol} ${r.startDay}`, r])).values()].sort((a, b) => a.start - b.start || (a.symbol < b.symbol ? -1 : 1));
  const first = rows[0]?.start ?? 0;
  const stretch = (r: JudgedRow) => Math.floor((r.start - first) / PICKS_V1.days);
  const count = (list: readonly JudgedRow[]) => ({ picks: list.length, days: new Set(list.map((r) => r.startDay)).size, stretches: new Set(list.map(stretch)).size });
  const describe = (verdict: Verdict, list: readonly JudgedRow[], judgedOn: string | null): Judgement => {
    const range = pooledMean(list.map((r) => ({ value: r.similar, cluster: String(stretch(r)) })));
    const c = count(list), half = range.se === null ? null : PICKS_V1.width * t95(c.stretches - 1) * range.se;
    const meanSpy = mean(list.map((r) => r.spy)), meanSimilar = range.mean;
    const low = meanSimilar === null || half === null ? null : meanSimilar - half, high = meanSimilar === null || half === null ? null : meanSimilar + half;
    const aboveSpy = meanSpy !== null && meanSpy > 0, aboveSimilar = meanSimilar !== null && meanSimilar > 0, lowAboveZero = low !== null && low > 0;
    return { verdict: verdict === "pass" && !(aboveSpy && aboveSimilar && lowAboveZero) ? "fail" : verdict, ...c, judgedOn, meanSpy, meanSimilar, low, high, aboveSpy, aboveSimilar, lowAboveZero };
  };

  const inTime = rows.filter((r) => r.endDay <= PICKS_V1.deadline);
  for (const day of new Set(inTime.map((r) => r.endDay))) {
    const done = inTime.filter((r) => r.endDay <= day), c = count(done);
    if (c.picks >= PICKS_V1.minPicks && c.days >= PICKS_V1.minDays && c.stretches >= PICKS_V1.minStretches) return describe("pass", done, day);
  }
  if (today <= PICKS_V1.deadline) return describe("collecting", rows, null);
  const c = count(inTime);
  return describe(c.picks >= PICKS_V1.minAtDeadline && c.stretches >= PICKS_V1.minStretches ? "pass" : "not-enough", inTime, PICKS_V1.deadline);
}

export interface PickGroup { label: string; picks: number; scored: number; spy: number | null; similar: number | null }

/** The month's averages for some picks. Only picks with both numbers count, so the two averages describe the same ones. */
export function groupOf(label: string, picks: readonly ScoredPick[]): PickGroup {
  const scored = picks.flatMap((p) => (p.month.spy !== null && p.month.similar !== null ? [{ spy: p.month.spy, similar: p.month.similar }] : []));
  return { label, picks: picks.length, scored: scored.length, spy: mean(scored.map((s) => s.spy)), similar: mean(scored.map((s) => s.similar)) };
}

export interface PickReport { picks: ScoredPick[]; judgement: Judgement }

export async function loadPicks(db: PrismaClient, now: Date, benchmark: string = PICKS_V1.benchmark): Promise<PickReport> {
  const rows = await db.myPick.findMany({ orderBy: { id: "desc" } });
  const today = etParts(now).date;
  if (rows.length === 0) return { picks: [], judgement: judge([], today) };
  const symbols = new Set([benchmark, ...rows.flatMap((r) => [r.symbol, ...(Array.isArray(r.watched) ? r.watched.filter((s): s is string => typeof s === "string") : [])])]);
  const from = new Date(Math.min(...rows.map((r) => r.createdAt.getTime())) - BEFORE_DAYS * 86_400_000);
  const bars = await db.bar.findMany({
    where: { symbol: { in: [...symbols] }, interval: "day", ts: { gte: from, lt: new Date(`${today}T00:00:00Z`) } }, // today's bar isn't final yet
    orderBy: { ts: "asc" },
  });
  const series = new Map<string, PriceDay[]>([...symbols].map((s) => [s, []]));
  for (const b of bars) series.get(b.symbol)!.push(b);
  const prices = new Prices(benchmark, series);
  const picks = rows.map((r) => scorePick(r, prices, benchmark));
  const judged = picks.flatMap((p): JudgedRow[] => (p.start !== null && p.month.spy !== null && p.month.similar !== null
    ? [{ symbol: p.symbol, start: p.start, startDay: p.startDay, endDay: prices.calendar[p.start + PICKS_V1.days], spy: p.month.spy, similar: p.month.similar }] : []));
  return { picks, judgement: judge(judged, today) };
}
