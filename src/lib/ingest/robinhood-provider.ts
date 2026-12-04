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

/**
 * Market data from the Robinhood MCP, through the Claude CLI bridge. Each method
 * is one bridge run (two for a portfolio with positions), with every call
 * spelled out in advance.
 */
export class RobinhoodProvider implements MarketDataProvider {
  readonly name = "robinhood";
  private account: string | null = null;
  private spent: number | null = 0;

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

  private async call(calls: BridgeCall[]): Promise<unknown[]> {
    const run = await this.read(calls, this.bridge);
    this.spent = this.spent === null || run.costUsd === null ? null : this.spent + run.costUsd;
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

  async getQuotes(symbols: string[]): Promise<QuoteInput[]> {
    if (symbols.length === 0) return [];
    const calls: BridgeCall[] = [];
    for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
      calls.push({ tool: "get_equity_quotes", input: { symbols: symbols.slice(i, i + QUOTE_BATCH).join(",") } });
    }
    return (await this.call(calls)).flatMap(parseQuotes);
  }

  async getPortfolio(): Promise<PortfolioInput> {
    const ts = this.now();
    const account_number = await this.accountNumber();
    const [portfolioResponse, positionsResponse] = await this.call([
      { tool: "get_portfolio", input: { account_number } },
      { tool: "get_equity_positions", input: { account_number } },
    ]);
    const portfolio = parsePortfolio(portfolioResponse);
    const held = parsePositions(positionsResponse);

    // Positions carry no price, so value them at the latest quote.
    const quotes = held.length > 0 ? await this.getQuotes(held.map((p) => p.symbol)) : [];
    const price = new Map(quotes.map((q) => [q.symbol, q.last]));
    const positions = held.map((p) => {
      const last = price.get(p.symbol);
      if (last === undefined) throw new ResponseError("get_equity_quotes", `no quote for held symbol ${p.symbol}`);
      return { ...p, marketValue: Math.round(p.quantity * last * 100) / 100 };
    });
    return { ts, ...portfolio, positions };
  }
}
