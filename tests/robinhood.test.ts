import { describe, expect, it } from "vitest";
import type { BridgeCall, bridgeRead } from "@/lib/broker/cli-bridge";
import {
  agenticAccountNumber,
  parseDailyBars,
  parseOrders,
  parsePortfolio,
  parsePositions,
  parseQuotes,
  parseTradeApprovals,
  spanFor,
} from "@/lib/broker/robinhood";
import { RobinhoodProvider } from "@/lib/ingest/robinhood-provider";

// Made-up responses in the exact shape the probe recorded on 2026-12-04.
// No real account data: the repository is public.

const wrap = (data: unknown) => JSON.stringify({ data, guide: "advice for the model" });

const account = (over: object) => ({
  account_number: "FAKE0000",
  rhs_account_number: "",
  rhc_account_number: "",
  type: "cash",
  unsettled_funds: "0.00",
  brokerage_account_type: "individual",
  is_default: false,
  agentic_allowed: false,
  option_level: "",
  management_type: "self_directed",
  affiliate: "rhf",
  state: "active",
  deactivated: false,
  permanently_deactivated: false,
  ...over,
});

const accounts = wrap({
  accounts: [
    account({ account_number: "FAKE0001", is_default: true, type: "margin" }),
    account({ account_number: "FAKE0002", brokerage_account_type: "ira_roth" }),
    account({ account_number: "FAKE0003", agentic_allowed: true, type: "limited_margin" }),
  ],
});

const portfolio = wrap({
  total_value: "1250.430000",
  equity_value: "612.100000",
  options_value: "0.0000",
  futures_value: "0.0000",
  event_contracts_value: "0.0000",
  crypto_value: "0.0000",
  cash: "638.330000",
  pending_deposits: "0.0000",
  mutual_funds_value: "0.0000",
  fixed_income_value: "0.0000",
  currency: "USD",
  buying_power: { buying_power: "638.330000", unleveraged_buying_power: "638.330000", display_currency: "USD" },
  crypto_buying_power: { buying_power: "638.330000" },
});

/** One equity order in the shape the probe recorded on 2026-12-19. All values are made up. */
const rawOrder = (over: object = {}) => ({
  id: "0000aaaa-0000-0000-0000-000000000001",
  ref_id: "0000bbbb-0000-0000-0000-000000000001",
  instrument_id: "0000cccc-0000-0000-0000-000000000001",
  symbol: "AAA",
  side: "buy",
  type: "market",
  state: "filled",
  quantity: "2.00000000",
  cumulative_quantity: "2.00000000",
  price: null,
  stop_price: null,
  average_price: "100.40000000",
  fees: "0.00",
  dollar_based_amount: null,
  time_in_force: "gfd",
  market_hours: "regular_hours",
  trigger: "immediate",
  placed_agent: "user",
  agent_initiated: false,
  created_at: "2026-10-14T14:05:12.345678Z",
  last_transaction_at: "2026-10-14T14:05:12.401Z",
  executions: [{ id: "0000dddd-0000-0000-0000-000000000001", price: "100.40000000", quantity: "2.00000000", timestamp: "2026-10-14T14:05:12.401Z", fees: "0.00" }],
  ...over,
});
const noOrders = wrap({ orders: [] });
const approvals = (on: boolean) =>
  wrap({ setting: { account_number: "FAKE0003", human_must_approve_trades: on, updated_at: "2026-12-01T12:00:00Z" } });

const quote = (symbol: string, over: object = {}) => ({
  symbol,
  quote: {
    symbol,
    last_trade_price: "100.250000",
    venue_last_trade_time: "2026-12-04T20:59:59.123456Z",
    last_non_reg_trade_price: "100.400000",
    venue_last_non_reg_trade_time: "2026-12-04T22:10:00.000001Z",
    adjusted_previous_close: "99.000000",
    previous_close: "99.000000",
    previous_close_date: "2026-12-03",
    bid_price: "100.390000",
    venue_bid_time: "2026-12-04T22:10:00Z",
    ask_price: "100.420000",
    venue_ask_time: "2026-12-04T22:10:00Z",
    has_traded: true,
    state: "active",
    ...over,
  },
  close: { symbol, date: "2026-12-03", price: "99.050000", interpolated: false, source: "official" },
});

const bar = (day: string, over: object = {}) => ({
  begins_at: `${day}T00:00:00Z`,
  open_price: "100.000000",
  close_price: "101.000000",
  high_price: "102.000000",
  low_price: "99.000000",
  volume: 123456,
  session: "reg",
  ...over,
});

const historicals = (symbol: string, bars: object[]) =>
  wrap({ results: [{ symbol, interval: "day", bounds: "regular", bars }] });

describe("response parsers", () => {
  it("picks the one agentic account", () => {
    expect(agenticAccountNumber(accounts)).toBe("FAKE0003");
  });

  it("refuses to guess when there isn't exactly one agentic account", () => {
    const none = wrap({ accounts: [account({})] });
    const two = wrap({ accounts: [account({ agentic_allowed: true }), account({ agentic_allowed: true })] });
    expect(() => agenticAccountNumber(none)).toThrow(/found 0/);
    expect(() => agenticAccountNumber(two)).toThrow(/found 2/);
  });

  it("reads the portfolio totals", () => {
    expect(parsePortfolio(portfolio)).toEqual({ accountValue: 1250.43, cash: 638.33, buyingPower: 638.33 });
  });

  it("reads positions, which may lack an average cost", () => {
    const positions = wrap({
      positions: [
        { symbol: "AAA", quantity: "3.000000", average_buy_price: "50.100000", type: "long" },
        { symbol: "BBB", quantity: "1.000000", type: "long" },
        { symbol: "CCC", quantity: "0.000000", average_buy_price: "10.000000", type: "long" },
      ],
    });
    expect(parsePositions(positions)).toEqual([
      { symbol: "AAA", quantity: 3, avgCost: 50.1 },
      { symbol: "BBB", quantity: 1, avgCost: null },
    ]);
    expect(parsePositions(wrap({ positions: [] }))).toEqual([]);
  });

  it("uses the more recent of the regular and extended-hours trades", () => {
    const [q] = parseQuotes(wrap({ results: [quote("AAA")] }));
    expect(q).toEqual({
      symbol: "AAA",
      ts: new Date("2026-12-04T22:10:00.000001Z"),
      last: 100.4,
      bid: 100.39,
      ask: 100.42,
      previousClose: 99.05,
    });
    const [reg] = parseQuotes(
      wrap({ results: [quote("AAA", { venue_last_non_reg_trade_time: "2026-12-04T12:00:00Z" })] }),
    );
    expect(reg.last).toBe(100.25);
  });

  it("drops a zero bid or ask, and skips untraded or halted symbols", () => {
    const quotes = parseQuotes(
      wrap({
        results: [
          quote("AAA", { bid_price: "0.000000" }),
          quote("BBB", { has_traded: false }),
          quote("CCC", { state: "halted" }),
        ],
      }),
    );
    expect(quotes.map((q) => [q.symbol, q.bid])).toEqual([["AAA", null]]);
  });

  it("reads daily bars and skips gap-fill bars", () => {
    const bars = parseDailyBars(
      historicals("SPY", [bar("2026-12-02"), bar("2026-12-03", { interpolated: true }), bar("2026-12-04")]),
    );
    expect(bars.map((b) => b.ts.toISOString().slice(0, 10))).toEqual(["2026-12-02", "2026-12-04"]);
    expect(bars[0]).toMatchObject({ symbol: "SPY", interval: "day", open: 100, high: 102, low: 99, close: 101, volume: 123456 });
  });

  it("fails loudly on text errors and changed shapes, without echoing much", () => {
    expect(() => parseQuotes("Error: rate limited")).toThrow(/get_equity_quotes: not JSON: Error: rate limited/);
    expect(() => parsePortfolio(wrap({ total_value: "abc", cash: "1", buying_power: { buying_power: "1" } }))).toThrow(
      /unexpected shape at data.total_value/,
    );
    expect(() => parseDailyBars({ not: "text" })).toThrow(/not text/);
  });

  it("chooses the shortest span that reaches back far enough", () => {
    expect(spanFor(15)).toBe("month");
    expect(spanFor(60)).toBe("3month");
    expect(spanFor(300)).toBe("year");
    expect(spanFor(1100)).toBe("5year");
    expect(spanFor(4000)).toBe("5year");
  });
});

describe("parseOrders", () => {
  it("keeps only what the unknown-order check needs", () => {
    const [o] = parseOrders(wrap({ orders: [rawOrder()] }));
    expect(o).toEqual({
      brokerId: "0000aaaa-0000-0000-0000-000000000001",
      symbol: "AAA",
      side: "buy",
      quantity: 2,
      state: "filled",
      createdAt: new Date("2026-10-14T14:05:12.345678Z"),
      placedAgent: "user",
      agentInitiated: false,
    });
    // No prices, fees, executions or other ids leave the parser.
    expect(Object.keys(o).sort()).toEqual(["agentInitiated", "brokerId", "createdAt", "placedAgent", "quantity", "side", "state", "symbol"]);
  });

  it("reads an empty list", () => {
    expect(parseOrders(noOrders)).toEqual([]);
  });

  it("keeps a dollar-based order with no share quantity yet", () => {
    const [o] = parseOrders(wrap({ orders: [rawOrder({ quantity: null, dollar_based_amount: "50.00", cumulative_quantity: "0" })] }));
    expect(o.quantity).toBeNull();
  });

  it("records who placed it, and missing agent fields as null", () => {
    const [a, b] = parseOrders(
      wrap({ orders: [rawOrder({ placed_agent: "some-agent", agent_initiated: true }), rawOrder({ id: "x2", placed_agent: undefined, agent_initiated: undefined })] }),
    );
    expect(a).toMatchObject({ placedAgent: "some-agent", agentInitiated: true });
    expect(b).toMatchObject({ placedAgent: null, agentInitiated: null });
  });

  it("normalizes the side and symbol case", () => {
    const [o] = parseOrders(wrap({ orders: [rawOrder({ side: "SELL", symbol: "aaa" })] }));
    expect(o).toMatchObject({ side: "sell", symbol: "AAA" });
  });

  it("ignores a next-page cursor", () => {
    expect(parseOrders(wrap({ orders: [rawOrder()], next: "opaque-cursor" }))).toHaveLength(1);
  });

  it.each([
    ["an unknown side", { side: "short" }, /order side "short" isn't supported/],
    ["a missing id", { id: undefined }, /unexpected shape at data\.orders\.0\.id/],
    ["an empty id", { id: "" }, /data\.orders\.0\.id/],
    ["a bad time", { created_at: "yesterday" }, /not a time: yesterday/],
    ["a non-numeric quantity", { quantity: "two" }, /data\.orders\.0\.quantity/],
  ])("fails loudly on %s", (_name, over, message) => {
    expect(() => parseOrders(wrap({ orders: [rawOrder(over)] }))).toThrow(message);
  });

  it("fails on a changed envelope or an error message", () => {
    expect(() => parseOrders(wrap({ results: [] }))).toThrow(/get_equity_orders: unexpected shape at data\.orders/);
    expect(() => parseOrders("FORBIDDEN: account not accessible")).toThrow(/get_equity_orders: not JSON/);
  });
});

describe("parseTradeApprovals", () => {
  it("reads the setting both ways", () => {
    expect(parseTradeApprovals(approvals(true))).toBe(true);
    expect(parseTradeApprovals(approvals(false))).toBe(false);
  });

  it("fails on a missing or non-boolean setting", () => {
    expect(() => parseTradeApprovals(wrap({ setting: {} }))).toThrow(/get_trade_approval_setting: unexpected shape at data\.setting\.human_must_approve_trades/);
    expect(() => parseTradeApprovals(wrap({ setting: { human_must_approve_trades: "true" } }))).toThrow(/human_must_approve_trades/);
    expect(() => parseTradeApprovals(wrap({}))).toThrow(/data\.setting/);
  });
});

describe("RobinhoodProvider", () => {
  const NOW = new Date("2026-12-04T22:15:00Z");

  /** A fake bridge that answers from a table and records every call. */
  function fakeBridge(answer: (call: BridgeCall) => string) {
    const calls: BridgeCall[] = [];
    const read = (async (batch: BridgeCall[]) => {
      calls.push(...batch);
      return { results: batch.map((c) => ({ ...c, response: answer(c) })), costUsd: 0.001 };
    }) as typeof bridgeRead;
    return { calls, read };
  }

  it("asks for each symbol's history with the right span and trims to the range", async () => {
    const { calls, read } = fakeBridge((c) =>
      historicals(String(c.input.symbol), [bar("2026-11-20"), bar("2026-11-25"), bar("2026-12-03")]),
    );
    const p = new RobinhoodProvider({}, () => NOW, read);
    const bars = await p.getDailyBars(["AAA", "BBB"], { from: new Date("2026-11-21T00:00:00Z"), to: NOW });

    expect(calls).toEqual([
      { tool: "get_equity_historicals", input: { symbol: "AAA", interval: "day", span: "month" } },
      { tool: "get_equity_historicals", input: { symbol: "BBB", interval: "day", span: "month" } },
    ]);
    expect(bars).toHaveLength(4);
    expect(p.drainCost()).toBeCloseTo(0.001);
    expect(p.drainCost()).toBe(0);
  });

  it.each([
    [0, []], [1, [1]], [10, [10]], [11, [10, 1]], [31, [10, 10, 10, 1]],
  ])("fetches bars for %i symbols in runs of 10, one after another", async (n, sizes) => {
    const symbols = Array.from({ length: n }, (_, i) => `S${i}`);
    const batches: string[][] = [];
    let running = 0;
    const read = (async (batch: BridgeCall[]) => {
      expect(++running).toBe(1);
      batches.push(batch.map((c) => String(c.input.symbol)));
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return { results: batch.map((c) => ({ ...c, response: historicals(String(c.input.symbol), [bar("2026-12-03")]) })), costUsd: 0.004 };
    }) as typeof bridgeRead;
    const p = new RobinhoodProvider({}, () => NOW, read);
    const bars = await p.getDailyBars(symbols, { from: new Date("2026-11-21T00:00:00Z"), to: NOW });
    expect(batches.map((b) => b.length)).toEqual(sizes);
    expect(batches.flat()).toEqual(symbols);
    expect(bars.map((b) => b.symbol)).toEqual(symbols);
    expect(p.drainCost()).toBeCloseTo(0.004 * sizes.length);
  });

  it("fails the whole bar fetch when a later run fails, stops there, and keeps the cost so far", async () => {
    let runs = 0;
    const read = (async (batch: BridgeCall[]) => {
      if (++runs === 2) throw new Error("Claude CLI timed out");
      return { results: batch.map((c) => ({ ...c, response: historicals(String(c.input.symbol), [bar("2026-12-03")]) })), costUsd: 0.004 };
    }) as typeof bridgeRead;
    const p = new RobinhoodProvider({}, () => NOW, read);
    await expect(p.getDailyBars(Array.from({ length: 31 }, (_, i) => `S${i}`), { from: new Date("2026-11-21T00:00:00Z"), to: NOW })).rejects.toThrow("timed out");
    expect(runs).toBe(2);
    expect(p.drainCost()).toBeCloseTo(0.004);
  });

  it("batches quotes 20 symbols per call", async () => {
    const symbols = Array.from({ length: 25 }, (_, i) => `S${i}`);
    const { calls, read } = fakeBridge((c) =>
      wrap({ results: String(c.input.symbols).split(",").map((s) => quote(s)) }),
    );
    const quotes = await new RobinhoodProvider({}, () => NOW, read).getQuotes(symbols);
    expect(calls.map((c) => String(c.input.symbols).split(",").length)).toEqual([20, 5]);
    expect(quotes).toHaveLength(25);
  });

  it("finds the agentic account once, then values positions at their quotes", async () => {
    const { calls, read } = fakeBridge((c) => {
      if (c.tool === "get_accounts") return accounts;
      if (c.tool === "get_portfolio") return portfolio;
      if (c.tool === "get_equity_positions") {
        return wrap({ positions: [{ symbol: "AAA", quantity: "2.000000", average_buy_price: "90.000000", type: "long" }] });
      }
      if (c.tool === "get_equity_orders") return wrap({ orders: [rawOrder()] });
      if (c.tool === "get_trade_approval_setting") return approvals(true);
      return wrap({ results: [quote("AAA")] });
    });
    const p = new RobinhoodProvider({}, () => NOW, read);
    const first = await p.getPortfolio();
    await p.getPortfolio();

    expect(first).toEqual({
      ts: NOW,
      accountValue: 1250.43,
      cash: 638.33,
      buyingPower: 638.33,
      positions: [{ symbol: "AAA", quantity: 2, avgCost: 90, marketValue: 200.8 }],
      orders: [
        {
          brokerId: "0000aaaa-0000-0000-0000-000000000001",
          symbol: "AAA",
          side: "buy",
          quantity: 2,
          state: "filled",
          createdAt: new Date("2026-10-14T14:05:12.345678Z"),
          placedAgent: "user",
          agentInitiated: false,
        },
      ],
      tradeApprovals: true,
    });
    expect(calls.filter((c) => c.tool === "get_accounts")).toHaveLength(1);
    for (const tool of ["get_portfolio", "get_equity_positions", "get_equity_orders", "get_trade_approval_setting"]) {
      expect(calls.find((c) => c.tool === tool)?.input).toEqual({ account_number: "FAKE0003" });
    }
  });

  /** Like fakeBridge, but keeps each bridge run's calls apart. */
  function runsBridge(answer: (call: BridgeCall) => string) {
    const runs: string[][] = [];
    const read = (async (batch: BridgeCall[]) => {
      runs.push(batch.map((c) => (c.tool === "get_equity_quotes" ? `quotes:${c.input.symbols}` : c.tool)));
      return { results: batch.map((c) => ({ ...c, response: answer(c) })), costUsd: 0.001 };
    }) as typeof bridgeRead;
    return { runs, read };
  }
  const holdsAAA = (c: BridgeCall) => {
    if (c.tool === "get_accounts") return accounts;
    if (c.tool === "get_portfolio") return portfolio;
    if (c.tool === "get_equity_positions") {
      return wrap({ positions: [{ symbol: "AAA", quantity: "2.000000", average_buy_price: "90.000000", type: "long" }] });
    }
    if (c.tool === "get_equity_orders") return noOrders;
    if (c.tool === "get_trade_approval_setting") return approvals(false);
    return wrap({ results: String(c.input.symbols).split(",").map((s) => quote(s)) });
  };
  const ACCOUNT_CALLS = ["get_portfolio", "get_equity_positions", "get_equity_orders", "get_trade_approval_setting"];

  it("fetches quotes and the portfolio in one run when combined, splitting the cost", async () => {
    const { runs, read } = runsBridge(holdsAAA);
    const p = new RobinhoodProvider({}, () => NOW, read);

    // First time: the account lookup, then one combined run; the held symbol
    // isn't known yet, so its quote takes one more run.
    p.combineNextQuotesWithPortfolio();
    expect((await p.getQuotes(["BBB"])).map((q) => q.symbol)).toEqual(["BBB"]);
    const first = await p.getPortfolio();
    expect(first.positions).toEqual([{ symbol: "AAA", quantity: 2, avgCost: 90, marketValue: 200.8 }]);
    expect(first.orders).toEqual([]);
    expect(first.tradeApprovals).toBe(false);
    expect(runs).toEqual([["get_accounts"], ["quotes:BBB", ...ACCOUNT_CALLS], ["quotes:AAA"]]);
    p.drainCost();

    // After that: one run, with the held symbol quoted alongside the watchlist.
    runs.length = 0;
    p.combineNextQuotesWithPortfolio();
    expect((await p.getQuotes(["BBB"])).map((q) => q.symbol)).toEqual(["BBB"]);
    expect(p.drainCost()).toBeCloseTo(0.0005);
    expect((await p.getPortfolio()).positions[0].marketValue).toBe(200.8);
    expect(p.drainCost()).toBeCloseTo(0.0005);
    expect(runs).toEqual([["quotes:BBB,AAA", ...ACCOUNT_CALLS]]);
  });

  it("reports a failed combined run to both jobs without a second run", async () => {
    let runs = 0;
    const read = (async () => {
      runs++;
      throw new Error("down");
    }) as typeof bridgeRead;
    const p = new RobinhoodProvider({}, () => NOW, read);
    p.combineNextQuotesWithPortfolio();
    await expect(p.getQuotes(["BBB"])).rejects.toThrow("down");
    await expect(p.getPortfolio()).rejects.toThrow("down");
    expect(runs).toBe(1);
  });

  it("doesn't use a combined portfolio that has gone stale", async () => {
    let now = NOW;
    const { runs, read } = runsBridge(holdsAAA);
    const p = new RobinhoodProvider({}, () => now, read);
    p.combineNextQuotesWithPortfolio();
    await p.getQuotes(["BBB"]);
    now = new Date(NOW.getTime() + 10 * 60_000);
    runs.length = 0;
    const later = await p.getPortfolio();
    expect(later.ts).toEqual(now);
    expect(runs[0]).toEqual(ACCOUNT_CALLS);
  });
});
