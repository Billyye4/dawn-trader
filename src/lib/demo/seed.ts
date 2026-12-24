import type { CliUsage, TokenCount } from "@/lib/claude-usage/read";
import { savePlanReadings } from "@/lib/claude-usage/store";
import type { PrismaClient } from "@/generated/prisma/client";
import { backfillEarnings } from "@/lib/earnings-history";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { ingestDailyBars, ingestEarnings, ingestPortfolio, ingestQuotes, recordOrders } from "@/lib/ingest/ingest";
import type { BarInput, DateRange, PortfolioInput } from "@/lib/ingest/types";
import { stopOnUnknownOrders } from "@/lib/kill-switch";
import { etParts, etToUtc } from "@/lib/worker/schedule";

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
    // Robinhood's trade approvals stay on until phase 5 (docs/research/unattended-orders.md).
    return { ts: now, accountValue: round2(CASH + invested), cash: CASH, buyingPower: CASH, positions, orders: [], tradeApprovals: true };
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

/** Fills an empty, migrated database with demo data as of `now`. */
export async function seedDemo(db: PrismaClient, now: Date): Promise<{ bars: number; snapshots: number }> {
  for (const { symbol, name } of DEMO_SYMBOLS) {
    await db.symbol.upsert({ where: { symbol }, create: { symbol, name, onWatchlist: true }, update: { name, onWatchlist: true } });
  }
  const provider = new DemoProvider();
  const days = recentWeekdays(now, 30);

  // The first worker run backfills three years of bars.
  const first = etToUtc(days[0], 16 * 60 + 30);
  await ingestDailyBars(db, { provider: provider.at(first), now: first, range: { from: new Date(first.getTime() - 3 * 365 * DAY_MS), to: first } });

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
