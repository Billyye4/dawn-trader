import { bridgeRead, type BridgeCall, type BridgeOptions } from "@/lib/broker/cli-bridge";
import {
  agenticAccountNumber,
  barsBatch,
  MAX_BARS_SYMBOLS,
  parseCandles,
  parseDailyBars,
  parseEarningsCalendar,
  parseOrders,
  parsePortfolio,
  parsePositions,
  parseQuotes,
  parseTradeApprovals,
  QUOTE_BATCH,
  ResponseError,
  wasCutShort,
} from "@/lib/broker/robinhood";
import { parsedOrRaw } from "@/lib/broker/shape";
import { dailyBarsCall, quarterHourCall, quotesCall } from "@/lib/broker/requests";
import { addTokens, halveTokens, NO_TOKENS, type CliUsage, type PlanReading, type TokenCount } from "@/lib/claude-usage/read";
import { addDays } from "@/lib/et-date";
import type { BarInput, CandleAnswer, DateRange, EarningsCalendar, MarketDataProvider, PortfolioInput, QuoteInput } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A portfolio fetched along with quotes is used only by a getPortfolio call this soon after. */
const COMBINED_FRESH_MS = 2 * 60 * 1000;

type Cost = number | null;
const addCost = (a: Cost, b: Cost): Cost => (a === null || b === null ? null : a + b);

/** The raw account responses one portfolio read collects, in call order. */
interface AccountResponses {
  portfolio: unknown;
  positions: unknown;
  orders: unknown;
  approvals: unknown;
}

/** What a combined quotes-and-portfolio run left for the getPortfolio call after it. */
type Pending =
  | ({ at: number; quotes: QuoteInput[]; cost: Cost; tokens: TokenCount | null } & AccountResponses)
  | { at: number; error: unknown };

/**
 * The account calls of every portfolio read: the portfolio, positions, recent
 * orders (for the unknown-order check) and the trade approvals setting. All four
 * go in the same CLI run, so the order check costs no extra run.
 */
function accountCalls(account_number: string): BridgeCall[] {
  return [
    { tool: "get_portfolio", input: { account_number } },
    { tool: "get_equity_positions", input: { account_number } },
    { tool: "get_equity_orders", input: { account_number } },
    { tool: "get_trade_approval_setting", input: { account_number } },
  ];
}

function accountResponses(responses: unknown[]): AccountResponses {
  const [portfolio, positions, orders, approvals] = responses;
  return { portfolio, positions, orders, approvals };
}

/** Reads the candle responses one by one, so a bad one costs only its own symbols. */
function candleAnswer(responses: unknown[]): CandleAnswer {
  const answer: CandleAnswer = { candles: [], problems: [] };
  for (const response of responses) {
    if (response === undefined) {
      answer.problems.push("the request for 15-minute candles got no answer");
      continue;
    }
    try {
      answer.candles.push(...parseCandles(response, "15minute"));
      // Unlike a cut-short history, each candle that did come is good, and the next run asks for the whole day again.
      if (wasCutShort(parsedOrRaw(response))) answer.problems.push("the 15-minute candles were cut short");
    } catch (error) {
      answer.problems.push(error instanceof Error ? error.message : "the 15-minute candles couldn't be read");
    }
  }
  return answer;
}

/**
 * Market data from the Robinhood MCP, through the Claude CLI bridge. Each method
 * is one bridge run (two for a portfolio with positions, unless their quotes
 * came with the last quote run), with every call spelled out in advance. A
 * portfolio read also brings the account's orders and the trade approvals setting.
 */
export class RobinhoodProvider implements MarketDataProvider {
  readonly name = "robinhood";
  private account: string | null = null;
  private spent: Cost = 0;
  private tokens: TokenCount | null = NO_TOKENS;
  private plan: PlanReading[] = [];
  /** Set by combineNextQuotesWithPortfolio; the next getQuotes fetches the portfolio too. */
  private combine = false;
  private pending: Pending | null = null;
  /** Symbols held at the last portfolio read, quoted along with the watchlist in a combined run. */
  private held: string[] = [];
  /** Set by candlesWithNextQuotes; the next getQuotes asks for these candles too. */
  private candleCalls: BridgeCall[] = [];
  private candles: CandleAnswer | null = null;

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

  drainUsage(): CliUsage {
    const usage = { tokens: this.tokens, plan: this.plan };
    this.tokens = NO_TOKENS;
    this.plan = [];
    return usage;
  }

  combineNextQuotesWithPortfolio(): void {
    this.combine = true;
  }

  candlesWithNextQuotes(symbols: string[], window: DateRange | null): void {
    this.candleCalls = [];
    for (let i = 0; window && i < symbols.length; i += MAX_BARS_SYMBOLS) {
      this.candleCalls.push({ ...quarterHourCall(symbols.slice(i, i + MAX_BARS_SYMBOLS), window.from, window.to), optional: true });
    }
  }

  takeCandles(): CandleAnswer | null {
    const candles = this.candles;
    this.candles = null;
    return candles;
  }

  /**
   * Makes the required calls, plus the candle calls if any are wanted, and
   * returns only the required ones' responses. Nothing wrong with the candles
   * reaches the caller, since prices and the account matter more.
   */
  private async callWithCandles(calls: BridgeCall[]): Promise<unknown[]> {
    const extra = this.candleCalls;
    this.candleCalls = [];
    this.candles = null;
    const responses = await this.call([...calls, ...extra]);
    if (extra.length > 0) this.candles = candleAnswer(responses.slice(calls.length));
    return responses.slice(0, calls.length);
  }

  private async call(calls: BridgeCall[]): Promise<unknown[]> {
    let reported = false;
    const onUsage = ({ tokens, plan }: CliUsage) => {
      reported = true;
      this.tokens = addTokens(this.tokens, tokens);
      this.plan.push(...plan);
    };
    let run;
    try {
      run = await this.read(calls, { ...this.bridge, onUsage });
    } finally {
      if (!reported) this.tokens = null; // a run that said nothing isn't a run that used nothing
    }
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

  /**
   * One request for as many symbols as fit (barsBatch), each in its own CLI run,
   * one after another. If one fails, the whole fetch fails and the worker tries
   * it again. Only finished days come back, so there's nothing to ask for from
   * today on.
   */
  async getDailyBars(symbols: string[], range: DateRange): Promise<BarInput[]> {
    const start = range.from.toISOString().slice(0, 10);
    if (symbols.length === 0 || start >= this.now().toISOString().slice(0, 10)) return [];
    const size = barsBatch(Math.ceil((this.now().getTime() - range.from.getTime()) / DAY_MS) + 1);
    const responses: unknown[] = [];
    for (let i = 0; i < symbols.length; i += size) {
      responses.push(...await this.call([dailyBarsCall(symbols.slice(i, i + size), start)]));
    }
    const from = Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), range.from.getUTCDate());
    return responses
      .flatMap(parseDailyBars)
      .filter((b) => b.ts.getTime() >= from && b.ts.getTime() <= range.to.getTime());
  }

  /**
   * One get_earnings_calendar call for every symbol (31 days at most). If
   * Robinhood cuts the window short, the coverage ends where it stopped.
   */
  async getEarnings(symbols: string[], window: { from: string; through: string }): Promise<EarningsCalendar> {
    if (symbols.length === 0) return { ...window, events: [] };
    const [response] = await this.call([
      { tool: "get_earnings_calendar", input: { start_date: window.from, end_date: window.through, symbols } },
    ]);
    const { events, nextStartDate } = parseEarningsCalendar(response);
    const through = nextStartDate !== null && nextStartDate <= window.through ? addDays(nextStartDate, -1) : window.through;
    return { from: window.from, through, events: events.filter((e) => e.reportDate <= through) };
  }

  private static quoteCalls(symbols: string[]): BridgeCall[] {
    const calls: BridgeCall[] = [];
    for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
      calls.push(quotesCall(symbols.slice(i, i + QUOTE_BATCH)));
    }
    return calls;
  }

  async getQuotes(symbols: string[]): Promise<QuoteInput[]> {
    if (this.combine) {
      this.combine = false;
      return this.quotesWithPortfolio(symbols);
    }
    if (symbols.length === 0) return [];
    return (await this.callWithCandles(RobinhoodProvider.quoteCalls(symbols))).flatMap(parseQuotes);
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
      const tokensBefore = this.tokens;
      this.tokens = NO_TOKENS;
      let responses;
      try {
        responses = await this.callWithCandles([...quoteCalls, ...accountCalls(account_number)]);
      } catch (error) {
        this.tokens = addTokens(tokensBefore, this.tokens); // the quotes job reports a failed run's tokens
        throw error;
      }
      const [quoteTokens, portfolioTokens] = halveTokens(this.tokens);
      this.tokens = addTokens(tokensBefore, quoteTokens);
      const run = before === null || this.spent === null ? null : this.spent - before;
      const share = run === null ? null : run / 2;
      this.spent = run === null ? null : (before as number) + (run - (share as number));
      const quotes = responses.slice(0, quoteCalls.length).flatMap(parseQuotes);
      this.pending = { at, quotes, cost: share, tokens: portfolioTokens, ...accountResponses(responses.slice(quoteCalls.length)) };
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
      this.tokens = addTokens(this.tokens, pending.tokens);
      return this.portfolioFrom(new Date(pending.at), pending, pending.quotes);
    }
    const ts = this.now();
    const account_number = await this.accountNumber();
    return this.portfolioFrom(ts, accountResponses(await this.call(accountCalls(account_number))), []);
  }

  /** Values each position at its latest quote, fetching any quote `known` lacks. */
  private async portfolioFrom(ts: Date, account: AccountResponses, known: QuoteInput[]): Promise<PortfolioInput> {
    const portfolio = parsePortfolio(account.portfolio);
    const held = parsePositions(account.positions);
    const orders = parseOrders(account.orders);
    const tradeApprovals = parseTradeApprovals(account.approvals);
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
    return { ts, ...portfolio, positions, orders, tradeApprovals };
  }
}
