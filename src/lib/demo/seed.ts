import type { CliUsage, TokenCount } from "@/lib/claude-usage/read";
import { savePlanReadings } from "@/lib/claude-usage/store";
import type { PrismaClient } from "@/generated/prisma/client";
import { dayShown, dayWindow } from "@/lib/dashboard/day-line";
import { backfillEarnings } from "@/lib/earnings-history";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { candlesToAsk, ingestCandles, WEEK_DAYS } from "@/lib/ingest/candles";
import { ingestDailyBars, ingestEarnings, ingestPortfolio, ingestQuotes, recordOrders } from "@/lib/ingest/ingest";
import type { BarInput, CandleAnswer, DateRange, PortfolioInput, QuarterHourInput } from "@/lib/ingest/types";
import { stopOnUnknownOrders } from "@/lib/kill-switch";
import { isTradingDay, tradingDaysTo } from "@/lib/market-calendar";
import type { StockThemeId } from "@/lib/stock-themes/list";
import { CANDLE_MIN, etParts, etToUtc, inRegularHours, session } from "@/lib/worker/schedule";

import { seedAgentDemo } from "./agent-seed";
import { seedDemoEntries } from "./market";
import { runScreen } from "@/lib/screen/run";

// Demo data for `npm run demo`: made-up companies with generated prices, run
// through the real ingest code so every screen has something to show.
//
// The symbols are six letters on purpose. US tickers are at most five, so
// none of these can be mistaken for a real stock.

export const DEMO_SYMBOLS = [
  { symbol: "AURORA", name: "Aurora Glassworks (demo)" },
  // Scaled down to about $25 (CHEAPER), so its sample order is for a few shares and can fill in steps.
  { symbol: "GRANIT", name: "Granite Ferry (demo)" },
  { symbol: "HALCYN", name: "Halcyon Robotics (demo)" },
  { symbol: "KESTRL", name: "Kestrel Aero (demo)" },
  { symbol: "LANTRN", name: "Lantern Grid (demo)" },
  { symbol: "MERIDN", name: "Meridian Seed Co. (demo)" },
  // Priced under the $100 order limit, so the second sample order in the inbox fits it.
  { symbol: "YARROW", name: "Yarrow Fields (demo)" },
  { symbol: "ZENITH", name: "Zenith Orchards (demo)" },
] as const;

/** Made-up themes for the made-up stocks. KESTRL has none, so Settings shows what that looks like. */
export const DEMO_THEMES = {
  AURORA: "everyday", GRANIT: "other", HALCYN: "ai-chips", LANTRN: "energy", MERIDN: "everyday", YARROW: "everyday", ZENITH: "everyday",
} as const satisfies Partial<Record<(typeof DEMO_SYMBOLS)[number]["symbol"], StockThemeId>>;

/** The generator starts every stock at $50 or more; this one trades at a fraction of its price. */
const CHEAPER: Readonly<Record<string, number>> = { GRANIT: 0.3 };

const HOLDINGS = [
  { symbol: "AURORA", quantity: 12 },
  { symbol: "HALCYN", quantity: 3 },
  { symbol: "LANTRN", quantity: 6 },
  { symbol: "MERIDN", quantity: 2 },
  { symbol: "ZENITH", quantity: 3 },
];
const CASH = 4_000;
/** Roughly what a real bridge run costs, so the spend panel has something to add up. */
const RUN_COST_USD = 0.0028;
const RUN_TOKENS: TokenCount = { input: 12, cacheWrite: 3_100, cacheRead: 9_400, output: 310 };
/** Made-up plan usage, for the bar in the header. */
const PLAN_USED = { five_hour: 23, seven_day: 41 };

/** How far back the made-up account goes. */
const HISTORY_DAYS = 550;

const DAY_MS = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Fake prices plus a portfolio valued at those prices, and a typical run cost. */
export class DemoProvider extends FakeProvider {
  override readonly name = "demo";
  // Shared with the base class, so quotes and the portfolio use the same moment.
  private readonly clock: { now: Date };

  constructor(seed = 7) {
    const clock = { now: new Date() };
    super({ seed, now: () => clock.now });
    this.clock = clock;
  }

  /** Sets the moment the next calls answer for. */
  at(now: Date): this {
    this.clock.now = now;
    return this;
  }

  drainCost(): number | null {
    return RUN_COST_USD;
  }

  drainUsage(): CliUsage {
    return { tokens: RUN_TOKENS, plan: [] };
  }

  // Quotes come from the bars, so this covers both.
  override async getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]> {
    return (await super.getDailyBars(symbols, range)).map((b) => {
      const by = CHEAPER[b.symbol];
      return by === undefined ? b : { ...b, open: round2(b.open * by), high: round2(b.high * by), low: round2(b.low * by), close: round2(b.close * by) };
    });
  }

  /** Made-up 15-minute candles for the next ingestCandles, set by seedWeekOfCandles. */
  candles: CandleAnswer | null = null;

  takeCandles(): CandleAnswer | null {
    return this.candles;
  }

  override async getPortfolio(): Promise<PortfolioInput> {
    const now = this.clock.now;
    const symbols = HOLDINGS.map((h) => h.symbol);
    const recent = await this.getDailyBars(symbols, { from: new Date(now.getTime() - 7 * DAY_MS), to: now });
    // Cost basis: the close about three months before today, fixed per symbol.
    const anchor = new Date(Date.UTC(2026, 8, 1));
    const old = await this.getDailyBars(symbols, { from: anchor, to: new Date(anchor.getTime() + 5 * DAY_MS) });
    const positions = HOLDINGS.map(({ symbol, quantity }) => {
      const last = recent.filter((b) => b.symbol === symbol).at(-1)!;
      const basis = old.find((b) => b.symbol === symbol)!;
      return { symbol, quantity, avgCost: basis.close, marketValue: round2(last.close * quantity) };
    });
    const invested = positions.reduce((n, p) => n + p.marketValue, 0);
    // Off, or a stop would wait for a tap and Dawn wouldn't buy (send.ts). On your real account it stays on until
    // Dawn can place real orders (docs/research/unattended-orders.md).
    return { ts: now, accountValue: round2(CASH + invested), cash: CASH, buyingPower: CASH, positions, orders: [], tradeApprovals: false };
  }
}

/** Weekday ET dates from `days` ago up to today, oldest first. */
function recentWeekdays(now: Date, days: number): string[] {
  const out: string[] = [];
  for (let back = days; back >= 0; back--) {
    const { date, weekday } = etParts(new Date(now.getTime() - back * DAY_MS));
    if (weekday >= 1 && weekday <= 5 && !out.includes(date)) out.push(date);
  }
  return out;
}

/**
 * A price every 15 minutes through the trading day on the Markets chart, from
 * the close before it to that day's close, or to the latest price while the
 * day is still going. The latest quote itself stays as it is.
 */
async function seedDayOfQuotes(db: PrismaClient, provider: DemoProvider, now: Date): Promise<void> {
  const day = dayShown(now);
  const { from, to } = dayWindow(day);
  const end = Math.min(now.getTime(), to.getTime());
  const times: Date[] = [];
  for (let t = end - 15 * 60_000; t >= from.getTime(); t -= 15 * 60_000) {
    if (isTradingDay(etParts(new Date(t)).date)) times.unshift(new Date(t)); // no trading over a weekend
  }
  // Prices move more in market hours than around them.
  const weights: number[] = times.map((t) => (inRegularHours(t) ? 6 : 1));
  const total = weights.reduce((a, b) => a + b, 1);
  const bars = await provider.at(now).getDailyBars(DEMO_SYMBOLS.map((s) => s.symbol), { from: new Date(Date.parse(day) - 7 * DAY_MS), to: new Date(day) });
  await db.quote.deleteMany({ where: { ts: { gte: from, lt: new Date(end) } } });
  for (const [i, { symbol }] of DEMO_SYMBOLS.entries()) {
    const [before, bar] = bars.filter((b) => b.symbol === symbol).slice(-2);
    // While the day is going, the line ends at the latest quote, whose made-up price can be from the next UTC day.
    const latest = await db.quote.findFirst({ where: { symbol, ts: { gte: new Date(end), lt: to } } });
    const [start, finish] = [latest?.previousClose ?? before.close, latest?.last ?? bar.close];
    let done = 0;
    await db.quote.createMany({ data: times.map((ts, n) => {
      done += weights[n] / total;
      const swing = ((bar.high - bar.low) / 2) * Math.sin(Math.PI * done) * (0.6 * Math.sin(9 * done + i) + 0.4 * Math.sin(31 * done + 2 * i));
      const last = round2(start + (finish - start) * done + swing);
      return { symbol, ts, last, bid: round2(last - 0.01), ask: round2(last + 0.01), previousClose: start, fetchedAt: ts };
    }) });
  }
}

/**
 * 15-minute candles for the past week, as far as the worker would have them:
 * along the line of made-up prices on the day it covers, and between each
 * earlier day's made-up open, high, low and close.
 */
async function seedWeekOfCandles(db: PrismaClient, provider: DemoProvider, now: Date): Promise<void> {
  const symbols = DEMO_SYMBOLS.map((s) => s.symbol);
  const window = await candlesToAsk(db, symbols, now);
  if (!window) return;
  const candles: QuarterHourInput[] = [];
  const step = CANDLE_MIN * 60_000;
  const lined = dayShown(now);
  const days = tradingDaysTo(etParts(new Date(window.to.getTime() - 1)).date, WEEK_DAYS);
  for (const [i, { symbol }] of DEMO_SYMBOLS.entries()) {
    for (const [d, day] of days.entries()) {
      const { start, end, candles: count } = session(day);
      const to = Math.min(end.getTime(), window.to.getTime());
      const bar = await db.bar.findFirst({ where: { symbol, interval: "day", ts: new Date(day) } });
      const quotes = day === lined ? await db.quote.findMany({ where: { symbol, ts: { gte: new Date(start.getTime() - step), lte: new Date(to + step) } }, orderBy: { ts: "asc" } }) : [];
      if (quotes.length === 0 && !bar) continue;
      const alongLine = (t: number) => {
        const next = Math.max(1, quotes.findIndex((q) => q.ts.getTime() >= t));
        const [a, b] = [quotes[next - 1], quotes[next] ?? quotes[next - 1]];
        const share = b === a ? 0 : (t - a.ts.getTime()) / (b.ts.getTime() - a.ts.getTime());
        return a.last + (b.last - a.last) * share;
      };
      const alongBar = (t: number) => {
        const done = (t - start.getTime()) / (end.getTime() - start.getTime());
        const swing = ((bar!.high - bar!.low) / 2) * Math.sin(Math.PI * done) * (0.7 * Math.sin(8 * done + i + 2 * d) + 0.3 * Math.sin(37 * done + i));
        return Math.min(bar!.high, Math.max(bar!.low, bar!.open + (bar!.close - bar!.open) * done + swing));
      };
      const at = quotes.length > 0 ? alongLine : alongBar;
      for (let t = start.getTime(), n = 0; t < to; t += step, n++) {
        const [open, close] = [round2(at(t)), round2(at(t + step))];
        const wick = (k: number) => open * 0.0012 * (0.35 + Math.abs(Math.sin(k * n + i + d)));
        candles.push({
          symbol, ts: new Date(t), open, close,
          high: round2(Math.max(open, close) + wick(2.3)), low: round2(Math.min(open, close) - wick(1.7)),
          // Busiest at the open and near the close.
          volume: Math.round(60_000 * (1 + 2 * Math.abs((2 * n) / (count - 1) - 1) ** 3 + 0.5 * Math.abs(Math.sin(5 * n + i + d)))),
        });
      }
    }
  }
  provider.candles = { candles, problems: [] };
  await ingestCandles(db, { provider, now, symbols, window });
}

/** Fills an empty, migrated database with demo data as of `now`. */
export async function seedDemo(db: PrismaClient, now: Date): Promise<{ bars: number; snapshots: number }> {
  for (const { symbol, name } of DEMO_SYMBOLS) {
    await db.symbol.upsert({ where: { symbol }, create: { symbol, name, onWatchlist: true }, update: { name, onWatchlist: true } });
  }
  const themesSet = new Date(now.getTime() - 9 * DAY_MS);
  await db.stockThemeChange.createMany({ data: Object.entries(DEMO_THEMES).map(([symbol, newTheme]) => ({ symbol, newTheme, requestedAt: themesSet, effectiveAt: themesSet })) });
  const provider = new DemoProvider();
  const days = recentWeekdays(now, 30);

  // The first worker run backfills three years of bars.
  const first = etToUtc(days[0], 16 * 60 + 30);
  await ingestDailyBars(db, { provider: provider.at(first), now: first, range: { from: new Date(first.getTime() - 3 * 365 * DAY_MS), to: first } });

  // The account's value on each weekday of the year and a half before that, so the
  // longer spans on Today's chart have something to show.
  for (const date of recentWeekdays(now, HISTORY_DAYS).filter((d) => d < days[0])) {
    const at = etToUtc(date, 16 * 60 + 15);
    const { accountValue, cash, buyingPower } = await provider.at(at).getPortfolio();
    await db.portfolioSnapshot.create({ data: { ts: at, accountValue, cash, buyingPower } });
  }

  // Then each weekday: bars after the close, and the portfolio a few times.
  for (const date of days) {
    for (const minutes of [10 * 60, 13 * 60, 16 * 60 + 15]) {
      const at = etToUtc(date, minutes);
      if (at > now) break;
      await ingestPortfolio(db, { provider: provider.at(at), now: at });
    }
    const close = etToUtc(date, 16 * 60 + 30);
    if (close <= now && date !== days[0]) {
      await ingestDailyBars(db, { provider: provider.at(close), now: close, range: { from: new Date(close.getTime() - 14 * DAY_MS), to: close } });
    }
  }

  // The last few hours of quotes, every 30 minutes.
  for (let back = 6; back >= 0; back--) {
    const at = new Date(now.getTime() - back * 30 * 60_000);
    await ingestQuotes(db, { provider: provider.at(at), now: at });
  }
  await seedDayOfQuotes(db, provider, now);
  await seedWeekOfCandles(db, provider.at(now), now);
  await ingestPortfolio(db, { provider: provider.at(now), now });
  // Made-up quarterly report dates, as the weekday morning fetch would store them.
  await ingestEarnings(db, { provider: provider.at(now), now, symbols: DEMO_SYMBOLS.map((s) => s.symbol) });

  // And the last few months' made-up results, as `npm run earnings -- --backfill` would.
  await backfillEarnings(db, provider.at(now), now);

  // One order Dawn didn't place, so the demo shows the unknown-order alert on
  // Today. Marking it seen there clears it, as it would for a real one.
  const placed = new Date(now.getTime() - 40 * 60_000);
  await recordOrders(
    db,
    [{ brokerId: "demo-order-1", symbol: "KESTRL", side: "buy", quantity: 4, state: "filled", createdAt: placed, placedAgent: "other-agent", agentInitiated: true }],
    new Date(now.getTime() - 30 * 60_000),
  );
  // The same order turns the kill switch on, so the demo opens stopped.
  await stopOnUnknownOrders(db, new Date(now.getTime() - 30 * 60_000));

  // The demo account already holds 5 stocks, over the default maximum of 3. This edit to 7,
  // in effect since last week, leaves room for the two sample orders.
  await db.riskLimitChange.create({ data: {
    key: "maxSymbolsHeld", oldValue: 3, newValue: 7, riskier: true, requestedAt: new Date(now.getTime() - 8 * DAY_MS), effectiveAt: new Date(now.getTime() - 7 * DAY_MS),
  } });
  // The unknown order above counts as a stock bought today, so two more need a day-trade budget of 3.
  await db.riskLimitChange.create({ data: {
    key: "maxDayTrades", oldValue: 2, newValue: 3, riskier: true, requestedAt: new Date(now.getTime() - 8 * DAY_MS), effectiveAt: new Date(now.getTime() - 7 * DAY_MS),
  } });
  // And an order that doesn't fill is cancelled after 2 minutes, not 10, so you don't wait long to see it.
  await db.riskLimitChange.create({ data: {
    key: "entryOrderMinutes", oldValue: 10, newValue: 2, riskier: false, requestedAt: new Date(now.getTime() - 7 * DAY_MS), effectiveAt: new Date(now.getTime() - 7 * DAY_MS),
  } });

  await savePlanReadings(db, [
    { window: "five_hour", usedPct: PLAN_USED.five_hour, resetsAt: new Date(now.getTime() + 2.5 * 3_600_000), readAt: now },
    { window: "seven_day", usedPct: PLAN_USED.seven_day, resetsAt: new Date(now.getTime() + 4 * DAY_MS), readAt: now },
  ]);

  await runScreen(db, { asOf: now });
  await seedAgentDemo(db, now);
  // Four of the holdings count as Dawn's own, so the exit monitor has something to sell. ZENITH doesn't.
  await seedDemoEntries(db, now);

  return { bars: await db.bar.count(), snapshots: await db.portfolioSnapshot.count() };
}
