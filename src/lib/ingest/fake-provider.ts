import { addDays, etDate } from "@/lib/et-date";
import type {
  BarInput,
  DateRange,
  EarningsCalendar,
  MarketDataProvider,
  PortfolioInput,
  QuoteInput,
} from "./types";

// A deterministic provider for tests and demo mode. The same seed always gives
// the same prices, so tests can assert exact values. Weekends have no bars.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Mulberry32: a tiny seeded random number generator. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export interface FakeProviderOptions {
  seed?: number;
  /** The clock used for quotes and the portfolio. */
  now?: () => Date;
}

export class FakeProvider implements MarketDataProvider {
  readonly name: string = "fake";
  private readonly seed: number;
  private readonly now: () => Date;

  constructor(options: FakeProviderOptions = {}) {
    this.seed = options.seed ?? 1;
    this.now = options.now ?? (() => new Date());
  }

  async getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]> {
    const bars: BarInput[] = [];
    for (const symbol of symbols) {
      const next = rng(this.seed ^ hash(symbol));
      // Walk from a fixed origin so a bar's price doesn't depend on the range asked for.
      let close = 50 + next() * 200;
      for (let t = Date.UTC(2020, 0, 1); t <= range.to.getTime(); t += DAY_MS) {
        const day = new Date(t);
        const weekday = day.getUTCDay();
        if (weekday === 0 || weekday === 6) continue;
        const open = close * (1 + (next() - 0.5) * 0.01);
        close = Math.max(1, open * (1 + (next() - 0.48) * 0.03));
        const high = Math.max(open, close) * (1 + next() * 0.01);
        const low = Math.min(open, close) * (1 - next() * 0.01);
        const volume = Math.round(1_000_000 + next() * 4_000_000);
        if (t < startOfUtcDay(range.from).getTime()) continue;
        bars.push({
          symbol,
          interval: "day",
          ts: day,
          open: round2(open),
          high: round2(high),
          low: round2(low),
          close: round2(close),
          volume,
        });
      }
    }
    return bars;
  }

  async getQuotes(symbols: string[]): Promise<QuoteInput[]> {
    const now = this.now();
    const bars = await this.getDailyBars(symbols, {
      from: new Date(now.getTime() - 7 * DAY_MS),
      to: now,
    });
    return symbols.flatMap((symbol) => {
      const own = bars.filter((b) => b.symbol === symbol);
      const last = own.at(-1);
      const prev = own.at(-2);
      if (!last) return [];
      return [
        {
          symbol,
          ts: now,
          last: last.close,
          bid: round2(last.close - 0.01),
          ask: round2(last.close + 0.01),
          previousClose: prev?.close ?? null,
        },
      ];
    });
  }

  /**
   * Made-up quarterly reports: each symbol reports every 91 days from its own
   * offset, before or after the market. SPY is a fund and never reports. Past
   * reports have made-up results: some beat, some miss, and some have no
   * expected figure.
   */
  async getEarnings(symbols: string[], window: { from: string; through: string }): Promise<EarningsCalendar> {
    const events: EarningsCalendar["events"] = [];
    const today = etDate(this.now());
    for (const symbol of symbols) {
      if (symbol === "SPY") continue;
      const h = hash(symbol) ^ this.seed;
      for (let date = addDays("2020-01-01", h % 91); date <= window.through; date = addDays(date, 91)) {
        if (date < window.from) continue;
        const next = rng(h ^ hash(date));
        const estimate = round2(0.5 + next() * 2), kind = next();
        events.push({
          symbol, reportDate: date, timing: h % 2 === 0 ? "am" : "pm", verified: true,
          fiscalYear: Number(date.slice(0, 4)), fiscalQuarter: Math.ceil(Number(date.slice(5, 7)) / 3),
          epsEstimate: kind < 0.2 ? null : estimate,
          epsActual: date >= today ? null : round2(estimate + (kind < 0.7 ? 0.08 : -0.06)),
        });
      }
    }
    return { ...window, events };
  }

  async getPortfolio(): Promise<PortfolioInput> {
    return {
      ts: this.now(),
      accountValue: 10_248.3,
      cash: 6_120.55,
      buyingPower: 6_120.55,
      positions: [
        { symbol: "FAKE", quantity: 10, avgCost: 101.2, marketValue: 1_043.5 },
        { symbol: "DEMO", quantity: 5, avgCost: 600.1, marketValue: 3_084.25 },
      ],
      // A fake account never has orders Dawn didn't place. The approvals setting
      // is left unread: generated data says nothing about a real account.
      orders: [],
    };
  }
}
