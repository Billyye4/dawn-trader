// The 15-minute candles' request: it rides along with a price run, and nothing
// that goes wrong with it may cost Dawn its prices, its account reading or its
// check for unknown orders. Accounts and prices are made up.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BridgeCall, BridgeError, bridgeRead } from "@/lib/broker/cli-bridge";
import { RobinhoodProvider } from "@/lib/ingest/robinhood-provider";

const TOOL = (name: string) => `mcp__robinhood-trading__${name}`;
const wrap = (data: unknown) => JSON.stringify({ data, guide: "advice for the model" });

describe("an optional call", () => {
  let dir: string;
  const fake = [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dawn-optional-"));
    process.env.FAKE_CLAUDE_LOG = path.join(dir, "log.jsonl");
    process.env.FAKE_CLAUDE_SCENARIO = path.join(dir, "scenario.json");
  });
  afterEach(() => {
    delete process.env.FAKE_CLAUDE_SCENARIO;
    delete process.env.FAKE_CLAUDE_LOG;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const scenario = (s: object) => writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(s));
  const runs = () => (existsSync(path.join(dir, "scenario.json.count")) ? Number(readFileSync(path.join(dir, "scenario.json.count"), "utf8")) : 0);
  const tried = () => readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).tool_name.replace(TOOL(""), ""));

  const quotes: BridgeCall = { tool: "get_equity_quotes", input: { symbols: ["AAA"] } };
  const orders: BridgeCall = { tool: "get_equity_orders", input: { account_number: "FAKE0003" } };
  const candles: BridgeCall = { tool: "get_equity_historicals", input: { symbols: ["AAA"], interval: "15minute" }, optional: true };
  const answered = (c: BridgeCall, tool_response: unknown) => ({ tool_name: TOOL(c.tool), tool_input: c.input, tool_response });

  it("comes back like any other when it works", async () => {
    scenario({ runs: [{ calls: [answered(quotes, "q"), answered(orders, "o"), answered(candles, "c")] }] });
    const run = await bridgeRead([quotes, orders, candles], { command: fake });
    expect(run.results.map((r) => r.response)).toEqual(["q", "o", "c"]);
    expect(runs()).toBe(1);
  });

  it("when refused or skipped: the others are returned, and it isn't asked for again", async () => {
    scenario({ runs: [{ calls: [answered(quotes, "q"), answered(orders, "o")] }, { calls: [answered(candles, "second try")] }] });
    const run = await bridgeRead([quotes, orders, candles], { command: fake });
    expect(run.results.map((r) => r.response)).toEqual(["q", "o", undefined]);
    expect(run.costUsd).toBe(0.0012);
    expect(runs()).toBe(1);
  });

  it("is left out when a required call has to be tried again", async () => {
    scenario({ runs: [{ calls: [answered(quotes, "q")] }, { calls: [answered(orders, "o"), answered(candles, "c")] }] });
    const run = await bridgeRead([quotes, orders, candles], { command: fake });
    expect(run.results.map((r) => r.response)).toEqual(["q", "o", undefined]);
    expect(runs()).toBe(2);
  });

  it("keeps its first answer when a required call is tried again", async () => {
    scenario({ runs: [{ calls: [answered(quotes, "q"), answered(candles, "c")] }, { calls: [answered(orders, "o")] }] });
    const run = await bridgeRead([quotes, orders, candles], { command: fake });
    expect(run.results.map((r) => r.response)).toEqual(["q", "o", "c"]);
  });

  it("never stands in for a required one", async () => {
    scenario({ calls: [answered(quotes, "q"), answered(candles, "c")] });
    await expect(bridgeRead([quotes, orders, candles], { command: fake })).rejects.toThrow(/^No result for: get_equity_orders$/);
  });

  it("a server that isn't connected is still reported", async () => {
    scenario({ calls: [] });
    await expect(bridgeRead([quotes, candles], { command: fake })).rejects.toThrow(/^No Robinhood tool was called/);
  });

  it("must still be a read tool, and pass the gate", async () => {
    await expect(bridgeRead([quotes, { tool: "place_equity_order", input: {}, optional: true }], { command: fake })).rejects.toThrow(/Not a read tool/);
    scenario({ skipGate: true, calls: [answered(quotes, "q"), answered(candles, "c")] });
    await expect(bridgeRead([quotes, candles], { command: fake })).rejects.toThrow(/without passing Dawn's gate/);
    scenario({ calls: [answered(quotes, "q"), { ...answered(candles, "c"), tool_input: { ...candles.input, interval: "5minute" } }] });
    expect((await bridgeRead([quotes, candles], { command: fake })).results[1].response).toBeUndefined();
    expect(tried().slice(-2)).toEqual(["get_equity_quotes", "get_equity_historicals"]);
  });

  // The fake CLI answers in well under these limits, then hangs far past them.
  const HANG = { hangMs: 60_000 };
  it("that hangs doesn't cost the others their answers", { timeout: 40_000 }, async () => {
    scenario({ calls: [answered(quotes, "q"), answered(orders, "o")], ...HANG });
    const run = await bridgeRead([quotes, orders, candles], { command: fake, timeoutMs: 6_000 });
    expect(run.results.map((r) => r.response)).toEqual(["q", "o", undefined]);
    expect(run.costUsd).toBeNull(); // it never got to say
  });

  it.each([
    ["with a required answer missing", [quotes, orders, candles]],
    ["with nothing optional in it", [quotes]],
  ])("a run that hangs %s fails at once, without a second try", { timeout: 40_000 }, async (_, calls) => {
    const hung = { calls: [answered(quotes, "q")], ...HANG };
    scenario({ runs: [hung, hung] });
    const error = await bridgeRead(calls, { command: fake, timeoutMs: 4_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeError);
    expect(String(error)).toContain("timed out");
    expect(runs()).toBe(1);
  });
});

describe("the price run with candles", () => {
  const NOW = new Date("2026-12-09T15:20:00Z"); // a Wednesday, 10:20 AM ET
  const WINDOW = { from: new Date("2026-12-09T14:30:00Z"), to: new Date("2026-12-09T15:15:00Z") };
  const accounts = wrap({ accounts: [{
    account_number: "FAKE0003", rhs_account_number: "", rhc_account_number: "", type: "cash", unsettled_funds: "0.00", brokerage_account_type: "individual",
    is_default: false, agentic_allowed: true, option_level: "", management_type: "self_directed", affiliate: "rhf", state: "active", deactivated: false, permanently_deactivated: false,
  }] });
  const portfolio = wrap({ total_value: "500.00", cash: "500.00", currency: "USD", buying_power: { buying_power: "500.00", unleveraged_buying_power: "500.00", display_currency: "USD" } });
  const quote = (symbol: string) => ({ quote: {
    symbol, last_trade_price: "100.40", venue_last_trade_time: "2026-12-09T15:19:00Z", last_non_reg_trade_price: null, venue_last_non_reg_trade_time: null,
    bid_price: "100.39", ask_price: "100.41", previous_close: "100.00", state: "active", has_traded: true,
  }, symbol });
  const candle = (at: string, over: object = {}) => ({
    begins_at: `2026-12-09T${at}:00Z`, open_price: "100.00", high_price: "101.00", low_price: "99.00", close_price: "100.50", volume: 1200, session: "reg", interpolated: false, ...over,
  });
  const good = (symbols: string[]) => wrap({ results: symbols.map((symbol) => ({ symbol, interval: "15minute", bounds: "regular", bars: [candle("14:30"), candle("14:45")] })) });

  function provider(answerCandles: (symbols: string[]) => unknown) {
    const runs: BridgeCall[][] = [];
    const read = (async (batch: BridgeCall[]) => {
      runs.push(batch);
      const response = (c: BridgeCall) => {
        if (c.tool === "get_accounts") return accounts;
        if (c.tool === "get_portfolio") return portfolio;
        if (c.tool === "get_equity_positions") return wrap({ positions: [] });
        if (c.tool === "get_equity_orders") return wrap({ orders: [], next: null });
        if (c.tool === "get_trade_approval_setting") return wrap({ setting: { human_must_approve_trades: true } });
        if (c.tool === "get_equity_historicals") return answerCandles(c.input.symbols as string[]);
        return wrap({ results: (c.input.symbols as string[]).map(quote) });
      };
      return { results: batch.map((c) => ({ ...c, response: response(c) })), costUsd: 0.002 };
    }) as typeof bridgeRead;
    return { runs, p: new RobinhoodProvider({}, () => NOW, read) };
  }

  it("asks for the day so far, for every stock at once, in the run it already makes", async () => {
    const { runs, p } = provider(good);
    p.combineNextQuotesWithPortfolio();
    p.candlesWithNextQuotes(["AAA", "BBB"], WINDOW);
    expect(await p.getQuotes(["AAA", "BBB"])).toHaveLength(2);
    expect(runs).toHaveLength(2); // the account lookup, once per process, then the one run
    expect(runs[1].map((c) => [c.tool, c.optional ?? false])).toEqual([
      ["get_equity_quotes", false], ["get_portfolio", false], ["get_equity_positions", false], ["get_equity_orders", false], ["get_trade_approval_setting", false],
      ["get_equity_historicals", true],
    ]);
    expect(runs[1].at(-1)!.input).toEqual({
      symbols: ["AAA", "BBB"], interval: "15minute", start_time: "2026-12-09T14:30:00.000Z", end_time: "2026-12-09T15:15:00.000Z", bounds: "regular",
    });
    const answer = p.takeCandles()!;
    expect(answer.problems).toEqual([]);
    expect(answer.candles).toHaveLength(4);
    expect(answer.candles[0]).toEqual({ symbol: "AAA", ts: new Date("2026-12-09T14:30:00Z"), open: 100, high: 101, low: 99, close: 100.5, volume: 1200 });
    expect((await p.getPortfolio()).accountValue).toBe(500);
    expect(runs).toHaveLength(2);
  });

  it("goes with a plain quotes run too, and is asked for only once", async () => {
    const { runs, p } = provider(good);
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    await p.getQuotes(["AAA"]);
    expect(runs[0].map((c) => c.tool)).toEqual(["get_equity_quotes", "get_equity_historicals"]);
    expect(p.takeCandles()!.candles).toHaveLength(2);
    expect(p.takeCandles()).toBeNull();
    await p.getQuotes(["AAA"]);
    expect(runs[1].map((c) => c.tool)).toEqual(["get_equity_quotes"]);
    expect(p.takeCandles()).toBeNull();
  });

  it("asking for none takes back an earlier request", async () => {
    const { runs, p } = provider(good);
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    p.candlesWithNextQuotes(["AAA"], null);
    await p.getQuotes(["AAA"]);
    expect(runs[0].map((c) => c.tool)).toEqual(["get_equity_quotes"]);
  });

  it("splits more than 75 stocks over requests in the same run", async () => {
    const symbols = Array.from({ length: 80 }, (_, i) => `T${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`);
    const { runs, p } = provider(good);
    p.candlesWithNextQuotes(symbols, WINDOW);
    await p.getQuotes(symbols);
    const asked = runs[0].filter((c) => c.tool === "get_equity_historicals").map((c) => c.input.symbols as string[]);
    expect(asked.map((s) => s.length)).toEqual([75, 5]);
    expect(asked.flat()).toEqual(symbols);
    expect(new Set(p.takeCandles()!.candles.map((c) => c.symbol)).size).toBe(80);
  });

  it.each([
    ["got no answer", undefined, /no answer/],
    ["was refused", "Error: rate limited", /./],
    ["was garbled", wrap({ results: [{ symbol: "AAA", interval: "15minute", bars: [{ begins_at: "not a time" }] }] }), /./],
    ["came in another size", wrap({ results: [{ symbol: "AAA", interval: "5minute", bars: [candle("14:30")] }] }), /asked for 15minute bars, got "5minute"/],
  ])("the prices, the account and the order check still go through when it %s", async (_, response, problem) => {
    const { p } = provider(() => response);
    p.combineNextQuotesWithPortfolio();
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    expect((await p.getQuotes(["AAA"]))[0].last).toBe(100.4);
    const answer = p.takeCandles()!;
    expect(answer.candles).toEqual([]);
    expect(answer.problems).toEqual([expect.stringMatching(problem)]);
    expect(await p.getPortfolio()).toMatchObject({ accountValue: 500, orders: [], tradeApprovals: true });
  });

  it("one bad answer of two costs only its own stocks", async () => {
    const symbols = Array.from({ length: 76 }, (_, i) => `T${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`);
    const { p } = provider((asked) => (asked.length === 75 ? "nonsense" : good(asked)));
    p.candlesWithNextQuotes(symbols, WINDOW);
    await p.getQuotes(symbols);
    const answer = p.takeCandles()!;
    expect(answer.candles.map((c) => c.symbol)).toEqual([symbols[75], symbols[75]]);
    expect(answer.problems).toHaveLength(1);
  });

  it("keeps what came of a cut-short answer, and says so", async () => {
    const { p } = provider(() => wrap({ results: [{ symbol: "AAA", interval: "15minute", bars: [candle("14:30")], next_end_time: "2026-12-09T14:30:00Z" }] }));
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    await p.getQuotes(["AAA"]);
    expect(p.takeCandles()).toMatchObject({ candles: [{ symbol: "AAA" }], problems: ["the 15-minute candles were cut short"] });
  });

  it("skips the gap-filling candles Robinhood marks", async () => {
    const { p } = provider(() => wrap({ results: [{ symbol: "AAA", interval: "15minute", bars: [candle("14:30"), candle("14:45", { interpolated: true })] }] }));
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    await p.getQuotes(["AAA"]);
    expect(p.takeCandles()!.candles.map((c) => c.ts.toISOString())).toEqual(["2026-12-09T14:30:00.000Z"]);
  });

  it("a failed price run leaves no candles behind for the next one", async () => {
    let down = false;
    const { p, runs } = provider(() => { if (down) throw new Error("down"); return good(["AAA"]); });
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    await p.getQuotes(["AAA"]); // not taken
    down = true;
    p.candlesWithNextQuotes(["AAA"], WINDOW);
    await expect(p.getQuotes(["AAA"])).rejects.toThrow("down");
    expect(p.takeCandles()).toBeNull();
    down = false;
    await p.getQuotes(["AAA"]);
    expect(runs.at(-1)!.map((c) => c.tool)).toEqual(["get_equity_quotes"]);
  });
});
