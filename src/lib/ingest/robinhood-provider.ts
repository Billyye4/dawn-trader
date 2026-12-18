import { bridgeRead, type BridgeCall, type BridgeOptions } from "@/lib/broker/cli-bridge";
import {
  agenticAccountNumber,
  parseDailyBars,
  parsePortfolio,
  parsePositions,
  parseQuotes,
  QUOTE_BATCH,
  ResponseError,
  spanFor,
} from "@/lib/broker/robinhood";
import type { BarInput, DateRange, MarketDataProvider, PortfolioInput, QuoteInput } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A portfolio fetched along with quotes is used only by a getPortfolio call this soon after. */
const COMBINED_FRESH_MS = 2 * 60 * 1000;

type Cost = number | null;
const addCost = (a: Cost, b: Cost): Cost => (a === null || b === null ? null : a + b);

/** What a combined quotes-and-portfolio run left for the getPortfolio call after it. */
type Pending =
  | { at: number; portfolio: unknown; positions: unknown; quotes: QuoteInput[]; cost: Cost }
  | { at: number; error: unknown };

/**
 * Market data from the Robinhood MCP, through the Claude CLI bridge. Each method
 * is one bridge run (two for a portfolio with positions, unless their quotes
 * came with the last quote run), with every call spelled out in advance.
 */
export class RobinhoodProvider implements MarketDataProvider {
  readonly name = "robinhood";
  private account: string | null = null;
  private spent: Cost = 0;
  /** Set by combineNextQuotesWithPortfolio; the next getQuotes fetches the portfolio too. */
  private combine = false;
  private pending: Pending | null = null;
  /** Symbols held at the last portfolio read, quoted along with the watchlist in a combined run. */
  private held: string[] = [];

  constructor(
    private readonly bridge: BridgeOptions = {},
    private readonly now: () => Date = () => new Date(),
    private readonly read: typeof bridgeRead = bridgeRead,
  ) {}

  drainCost(): number | null {
    const spent = this.spent;
    this.spent = 0;
    return spent;
  }

  combineNextQuotesWithPortfolio(): void {
    this.combine = true;
  }

  private async call(calls: BridgeCall[]): Promise<unknown[]> {
    const run = await this.read(calls, this.bridge);
    this.spent = addCost(this.spent, run.costUsd);
    return run.results.map((r) => r.response);
  }

  /** The agentic account's number, looked up once per process. Never stored. */
  private async accountNumber(): Promise<string> {
    if (this.account === null) {
      const [accounts] = await this.call([{ tool: "get_accounts", input: {} }]);
      this.account = agenticAccountNumber(accounts);
    }
    return this.account;
  }

  async getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]> {
    if (symbols.length === 0) return [];
    // Spans count back from today, so the span must reach range.from.
    const days = Math.ceil((this.now().getTime() - range.from.getTime()) / DAY_MS) + 1;
    const span = spanFor(days);
    const responses = await this.call(
      symbols.map((symbol) => ({ tool: "get_equity_historicals", input: { symbol, interval: "day", span } })),
    );
    const from = Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), range.from.getUTCDate());
    return responses
      .flatMap(parseDailyBars)
      .filter((b) => b.ts.getTime() >= from && b.ts.getTime() <= range.to.getTime());
  }

  private static quoteCalls(symbols: string[]): BridgeCall[] {
    const calls: BridgeCall[] = [];
    for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
      calls.push({ tool: "get_equity_quotes", input: { symbols: symbols.slice(i, i + QUOTE_BATCH).join(",") } });
    }
    return calls;
  }

  async getQuotes(symbols: string[]): Promise<QuoteInput[]> {
    if (this.combine) {
      this.combine = false;
      return this.quotesWithPortfolio(symbols);
    }
    if (symbols.length === 0) return [];
    return (await this.call(RobinhoodProvider.quoteCalls(symbols))).flatMap(parseQuotes);
  }

  /**
   * One run for the watchlist's quotes and the portfolio. Held symbols are
   * quoted too, so the portfolio can be valued without another run. Half the
   * run's cost goes to the portfolio. A failure is kept for getPortfolio to
   * report, rather than starting a second run that would fail the same way.
   */
  private async quotesWithPortfolio(symbols: string[]): Promise<QuoteInput[]> {
    const at = this.now().getTime();
    try {
      const account_number = await this.accountNumber();
      const quoted = [...new Set([...symbols, ...this.held])];
      const quoteCalls = RobinhoodProvider.quoteCalls(quoted);
      const before = this.spent;
      const responses = await this.call([
        ...quoteCalls,
        { tool: "get_portfolio", input: { account_number } },
        { tool: "get_equity_positions", input: { account_number } },
      ]);
      const run = before === null || this.spent === null ? null : this.spent - before;
      const share = run === null ? null : run / 2;
      this.spent = run === null ? null : (before as number) + (run - (share as number));
      const quotes = responses.slice(0, quoteCalls.length).flatMap(parseQuotes);
      const [portfolio, positions] = responses.slice(quoteCalls.length);
      this.pending = { at, portfolio, positions, quotes, cost: share };
      const asked = new Set(symbols);
      return quotes.filter((q) => asked.has(q.symbol));
    } catch (error) {
      this.pending = { at, error };
      throw error;
    }
  }

  async getPortfolio(): Promise<PortfolioInput> {
    const pending = this.pending;
    this.pending = null;
    this.combine = false;
    if (pending && this.now().getTime() - pending.at <= COMBINED_FRESH_MS) {
      if ("error" in pending) throw pending.error;
      this.spent = addCost(this.spent, pending.cost);
      return this.portfolioFrom(new Date(pending.at), pending.portfolio, pending.positions, pending.quotes);
    }
    const ts = this.now();
    const account_number = await this.accountNumber();
    const [portfolioResponse, positionsResponse] = await this.call([
      { tool: "get_portfolio", input: { account_number } },
      { tool: "get_equity_positions", input: { account_number } },
    ]);
    return this.portfolioFrom(ts, portfolioResponse, positionsResponse, []);
  }

  /** Values each position at its latest quote, fetching any quote `known` lacks. */
  private async portfolioFrom(ts: Date, portfolioResponse: unknown, positionsResponse: unknown, known: QuoteInput[]): Promise<PortfolioInput> {
    const portfolio = parsePortfolio(portfolioResponse);
    const held = parsePositions(positionsResponse);
    this.held = held.map((p) => p.symbol);

    // Positions carry no price, so value them at the latest quote.
    const price = new Map(known.map((q) => [q.symbol, q.last]));
    const missing = this.held.filter((symbol) => !price.has(symbol));
    if (missing.length > 0) {
      for (const q of (await this.call(RobinhoodProvider.quoteCalls(missing))).flatMap(parseQuotes)) price.set(q.symbol, q.last);
    }
    const positions = held.map((p) => {
      const last = price.get(p.symbol);
      if (last === undefined) throw new ResponseError("get_equity_quotes", `no quote for held symbol ${p.symbol}`);
      return { ...p, marketValue: Math.round(p.quantity * last * 100) / 100 };
    });
    return { ts, ...portfolio, positions };
  }
}
