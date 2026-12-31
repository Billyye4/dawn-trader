// `npm run order:preview`: it asks for previews and can never place an order,
// says plainly what it saw, and prints nothing private. Every answer is made up.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeCall, bridgeOrder, bridgeRead, OrderCall, serverStatus } from "@/lib/broker/cli-bridge";
import { describeAnswer, judgePreview, masked, previewOnly, rehearse } from "@/lib/broker/order-rehearsal";
import { LOCKED_TOOLS, ORDER_TOOLS, READ_TOOLS } from "@/lib/broker/tools";
import type { CliUsage } from "@/lib/claude-usage/read";
import type { LimitOrder } from "@/lib/execution/broker";
import { BY_SETTING, NOT_ENOUGH, rawPreview, rawQuote, rawTradability, wrap } from "./helpers/robinhood";

const PREVIEW = "review_equity_order";
/** A Tuesday at 10 AM ET. */
const NOW = new Date("2027-01-05T15:00:00Z");
const ACCOUNT = "55512345";
const REFUSAL = '{"non_field_errors":["Made up: you have $1234.56 and need more."]}';
/** Every number that must never be printed. */
const PRIVATE = [ACCOUNT, "1234", "8765", "4321"];
const usage: CliUsage = { tokens: { input: 1000, cacheWrite: 2000, cacheRead: 17_000, output: 0 }, plan: [{ window: "five_hour", usedPct: 12.5, resetsAt: NOW, readAt: NOW }, { window: "seven_day", usedPct: 30, resetsAt: NOW, readAt: NOW }] };

const answers: Record<string, unknown> = {
  get_accounts: wrap({ accounts: [{ account_number: ACCOUNT, agentic_allowed: true }] }),
  get_equity_quotes: wrap({ results: [rawQuote("TEST", { last: 20, bid: 19.99, ask: 20.01, previousClose: 20, ts: NOW })] }),
  get_portfolio: wrap({ total_value: "8765.43", cash: "4321.09", buying_power: { buying_power: "4321.09" } }),
  get_equity_positions: wrap({ positions: [] }),
  get_equity_orders: wrap({ orders: [] }),
  get_trade_approval_setting: wrap({ setting: { human_must_approve_trades: true } }),
  get_equity_tradability: wrap({ results: [rawTradability()] }),
  get_equity_historicals: wrap({ results: [{ symbol: "TEST", interval: "day", bars: [] }] }),
};

interface Made {
  args?: string[];
  now?: Date;
  tools?: readonly string[];
  status?: string | Error;
  read?: (c: BridgeCall) => unknown;
  /** The answer to each preview, by order type. */
  order?: (type: string, input: Record<string, unknown>) => OrderCall;
  usage?: CliUsage;
}
async function run(made: Made = {}) {
  const [printed, sent, reads]: [string[], { tool: string; input: Record<string, unknown> }[], string[]] = [[], [], []];
  const status = vi.fn(async (options) => {
    if (made.status instanceof Error) throw made.status;
    options.onUsage(made.usage ?? usage);
    return { status: made.status ?? "connected", tools: [...(made.tools ?? [...READ_TOOLS, PREVIEW])], claudeVersion: "1" };
  }) as unknown as typeof serverStatus;
  const read: typeof bridgeRead = async (calls, options) => {
    options?.onUsage?.(made.usage ?? usage);
    reads.push(...calls.map((c) => c.tool));
    return { costUsd: 0, results: calls.map((c) => ({ ...c, response: made.read?.(c) ?? answers[c.tool] })) };
  };
  const send: typeof bridgeOrder = async (call, options) => {
    sent.push(call);
    options?.onUsage?.(made.usage ?? usage);
    return made.order?.(String(call.input.type), call.input) ?? { kind: "answer", response: rawPreview(call.input) };
  };
  const ok = await rehearse(made.args ?? ["TEST"], { clock: () => made.now ?? NOW, print: (l) => printed.push(l), status, read, send });
  const out = printed.join("\n");
  for (const secret of PRIVATE) expect(out, `printed ${secret}`).not.toContain(secret);
  return { ok, out, sent, reads, status };
}
const answered = (over: object) => (_: string, input: Record<string, unknown>): OrderCall => ({ kind: "answer", response: rawPreview(input, over) });

describe("a run", () => {
  it("asks for a buy and a stop, one share each, and says what it saw", async () => {
    const { ok, out, sent, reads } = await run();
    expect(ok).toBe(true);
    const common = { account_number: ACCOUNT, symbol: "TEST", quantity: "1", market_hours: "regular_hours" };
    expect(sent).toEqual([
      { tool: PREVIEW, input: { ...common, side: "buy", type: "limit", limit_price: "20.00", time_in_force: "gfd" } },
      { tool: PREVIEW, input: { ...common, side: "sell", type: "stop_market", stop_price: "19.00", time_in_force: "gtc" } },
    ]);
    expect(reads.every((t) => (READ_TOOLS as readonly string[]).includes(t))).toBe(true);
    expect(out.match(/OK {7}Stock, side, type, shares and price match/g)).toHaveLength(2);
    expect(out).toContain("trade approvals are on");
    // The check of the tools, two reads and two previews.
    expect(out).toContain("Claude runs: 5. Tokens: 100k.");
    expect(out).toContain("5-hour limit 12.5% used, weekly limit 30% used");
    expect(out).toContain("Nothing was bought or sold");
    expect(out).toContain(`put the ${PREVIEW} deny rule back`);
  });
  it("takes the stock in small letters", async () => {
    expect((await run({ args: ["test"] })).sent[0].input.symbol).toBe("TEST");
  });
  it("a price under a cent's worth of stop still makes a real order", async () => {
    const { sent } = await run({ read: (c) => (c.tool === "get_equity_quotes" ? wrap({ results: [rawQuote("TEST", { last: 0.01, bid: null, ask: null, previousClose: null, ts: NOW })] }) : undefined) });
    expect(sent.map((s) => s.input.limit_price ?? s.input.stop_price)).toEqual(["0.01", "0.01"]);
  });
  it("says so when usage isn't reported", async () => {
    expect((await run({ usage: { tokens: null, plan: [] } })).out).toMatch(/Tokens: not reported\.\nYour plan's limits weren't reported/);
  });
});

describe("it never asks for more than a preview", () => {
  it("refuses every other tool before it starts", async () => {
    const send = vi.fn(async () => ({ kind: "not-made" }) as OrderCall);
    const only = previewOnly(send);
    for (const tool of [...ORDER_TOOLS.filter((t) => t !== PREVIEW), ...READ_TOOLS, ...LOCKED_TOOLS, "", "REVIEW_EQUITY_ORDER"]) await expect(only({ tool, input: {} }), tool).rejects.toThrow(/only asks for previews/);
    expect(send).not.toHaveBeenCalled();
    await only({ tool: PREVIEW, input: {} });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([...ORDER_TOOLS.filter((t) => t !== PREVIEW), "place_option_order", "decline_trade_approval"])("stops when Claude can see %s", async (tool) => {
    const { ok, out, sent, reads } = await run({ tools: [...READ_TOOLS, PREVIEW, tool] });
    expect([ok, sent, reads]).toEqual([false, [], []]);
    expect(out).toContain(`Stopped. Claude can see ${tool}`);
  });
  it("stops when your deny rules still hide the preview, and says which rule", async () => {
    const { ok, out, sent, reads } = await run({ tools: READ_TOOLS });
    expect([ok, sent, reads]).toEqual([false, [], []]);
    expect(out).toContain(`Take out only the ${PREVIEW} rule`);
  });
  it.each<[string, string | Error]>([["needs a sign-in", "needs-auth"], ["is missing", "missing"], ["can't be checked", new Error("Claude CLI not found for 55512345")]])("stops when Robinhood's server %s", async (_, status) => {
    const { ok, out, sent, reads } = await run({ status });
    expect([ok, sent, reads]).toEqual([false, [], []]);
    expect(out).toContain("PROBLEM");
  });
});

describe("what it's given", () => {
  it.each([[[]], [["TEST", "KO"]], [["T;DROP"]], [["--help"]], [[""]], [["ABCDEFGHIJKLM"]]])("%j isn't one stock, so nothing starts", async (args) => {
    const { ok, out, status } = await run({ args });
    expect(ok).toBe(false);
    expect(out).toContain("Name one stock");
    expect(status).not.toHaveBeenCalled();
  });
  it.each([["before the open", "2027-01-05T14:29:00Z"], ["after the close", "2027-01-05T21:00:00Z"], ["on a weekend", "2027-01-09T15:00:00Z"], ["on a holiday", "2027-01-01T15:00:00Z"]])("nothing starts %s", async (_, now) => {
    const { ok, out, status } = await run({ now: new Date(now) });
    expect(ok).toBe(false);
    expect(out).toContain("The market isn't open");
    expect(status).not.toHaveBeenCalled();
  });
  it.each<[string, (c: BridgeCall) => unknown]>([
    ["no price", (c) => (c.tool === "get_equity_quotes" ? wrap({ results: [] }) : undefined)],
    ["an account that can't be read", (c) => (c.tool === "get_portfolio" ? `Error for account ${ACCOUNT}` : undefined)],
  ])("%s ends it before any preview, and still says to put the rule back", async (_, read) => {
    const { ok, out, sent } = await run({ read });
    expect([ok, sent]).toEqual([false, []]);
    expect(out).toContain("PROBLEM  The price or the account couldn't be read");
    expect(out).toContain(`put the ${PREVIEW} deny rule back`);
  });
  it("a stock that can't be traded is noted, and the previews still say why", async () => {
    const { ok, out, sent } = await run({ read: (c) => (c.tool === "get_equity_tradability" ? wrap({ results: [rawTradability({ state: "inactive" })] }) : undefined) });
    expect([ok, sent.length]).toEqual([true, 2]);
    expect(out).toContain("NOTE     Robinhood says TEST can't be traded now.");
  });
});

describe("each answer", () => {
  it.each<[string, object, string]>([
    ["another price", { limit_price: "20.01", stop_price: "18.99" }, "price"], ["another number of shares", { quantity: "100" }, "number of shares"],
    ["another stock", { symbol: "OTHER" }, "stock"], ["another type", { type: "market" }, "order type"], ["the wrong hours", { market_hours: "all_day_hours" }, "order type"],
  ])("%s is a problem", async (_, over, what) => {
    const { ok, out } = await run({ order: answered(over) });
    expect(ok).toBe(false);
    expect(out).toContain(`Dawn reads a different ${what}`);
  });
  it("one wrong answer makes the whole run a problem, whichever it is", async () => {
    for (const wrong of ["limit", "stop_market"]) expect((await run({ order: (type, input) => answered(type === wrong ? { quantity: "2" } : {})(type, input) })).ok, wrong).toBe(false);
  });
  it("your approval being needed is a note, and any warning still shows", async () => {
    const { ok, out } = await run({ order: answered({ customer_approval_required: true, order_checks: { alertType: "NOT_ENOUGH_BUYING_POWER", title: "Too little", body: "You have $4321.09 in 55512345." } }) });
    expect(ok).toBe(true);
    expect(out).toContain("NOTE     Dawn would wait: Robinhood wants your approval");
    // Its usual advice is to turn approvals off, which this check doesn't need.
    expect(out).toContain("For this check, leave your trade approvals as they are.");
    expect(out).toContain("order_checks.alertType: NOT_ENOUGH_BUYING_POWER");
    expect(out).toContain("You have $####.## in ########.");
  });
  it("the real account's answers from 2026-12-31 are understood, with both reasons to wait", async () => {
    const { ok, out } = await run({ order: (type, input) => answered({ ...BY_SETTING, ...(type === "limit" ? NOT_ENOUGH : {}) })(type, input) });
    expect(ok).toBe(true);
    const at = out.indexOf("Sell 1 share");
    const [buy, stop] = [out.slice(0, at), out.slice(at)];
    expect(buy).toContain("It also has a warning about it (EQUITY_NOT_ENOUGH_BP).");
    expect(buy).toContain("equityNotEnoughBpAlertDetails.depositAmount.amount: ####.####");
    expect(stop).toContain("Dawn would wait: Robinhood wants your approval");
    expect(stop).not.toContain("warning about it");
    expect(stop).toContain("warning: none");
  });
  it("says what the answer leaves out, and only that", async () => {
    const unsaid = "NOTE     The answer doesn't say how long the order lasts or which hours it trades in, so a preview can't confirm that.";
    expect((await run()).out.split(unsaid)).toHaveLength(3);
    const { ok, out } = await run({ order: (type, input) => answered({ time_in_force: input.time_in_force })(type, input) });
    expect(ok).toBe(true);
    expect(out).toContain("The answer doesn't say which hours it trades in, so");
    expect((await run({ order: (type, input) => answered({ time_in_force: input.time_in_force, market_hours: input.market_hours })(type, input) })).out).not.toContain("doesn't say");
  });
  it.each<[string, object, RegExp]>([
    ["a warning Dawn can name", { order_checks: { alertType: "EQUITY_SUITABILITY" } }, /a warning about this order \(EQUITY_SUITABILITY\)/],
    ["one without a name", { order_checks: { list: [{ text: "Careful" }] } }, /order_checks\.list\[#\]\.text: Careful/],
    ["no word on warnings", { order_checks: undefined }, /didn't say whether it has a warning/],
    ["no word on approval", { customer_approval_required: undefined }, /didn't say whether this order needs your approval/],
  ])("%s is a note", async (_, over, text) => {
    const { ok, out } = await run({ order: answered(over) });
    expect(ok).toBe(true);
    expect(out).toMatch(text);
  });
  it.each<[string, OrderCall, boolean, RegExp]>([
    ["a refusal", { kind: "failed", error: REFUSAL }, true, /NOTE {5}Robinhood refused it: .*you have \$####\.## and need more/],
    ["a refusal as a normal answer", { kind: "answer", response: REFUSAL }, true, /NOTE {5}Robinhood refused it/],
    ["another failure", { kind: "failed", error: "Server error 1234" }, false, /PROBLEM {2}The call failed in a way Dawn doesn't know: Server error ####/],
    ["a skipped call", { kind: "not-made" }, true, /NOTE {5}Claude skipped the call/],
    ["a timeout", { kind: "unknown", why: "Claude CLI timed out after 45000 ms" }, true, /NOTE {5}No clear answer/],
    ["plain text", { kind: "answer", response: "Account 55512345 is busy" }, false, /PROBLEM {2}Dawn couldn't read the answer.*########/],
    ["nothing", { kind: "answer", response: undefined }, false, /PROBLEM {2}Dawn couldn't read the answer/],
    ["another shape", { kind: "answer", response: wrap({ preview: { symbol: "TEST" } }) }, false, /PROBLEM {2}Dawn couldn't read part of the answer: .*symbol/],
  ])("%s", async (_, call, ok, text) => {
    const result = await run({ order: () => call });
    expect(result.ok).toBe(ok);
    expect(result.out).toMatch(text);
    expect(result.sent).toHaveLength(2); // asked once each, never again
  });
  it("an answer to the buy never stands in for the stop's", async () => {
    const { out } = await run({ order: (type, input) => (type === "limit" ? answered({})(type, input) : { kind: "not-made" }) });
    const stop = out.slice(out.indexOf("(a stop)"));
    expect(stop).toContain("Claude skipped the call");
    expect(stop).not.toContain("structure:");
  });
  it("nor when the stop's preview fails before it starts", async () => {
    const { ok, out } = await run({ order: (type, input) => {
      if (type === "stop_market") throw new Error("Orders need DAWN_BRIDGE_LEAN=true.");
      return answered({})(type, input);
    } });
    expect(ok).toBe(false);
    const stop = out.slice(out.indexOf("(a stop)"));
    expect(stop).toContain("PROBLEM  It couldn't be asked: Orders need DAWN_BRIDGE_LEAN=true.");
    expect(stop).not.toContain("match the order");
  });
  it("a preview that couldn't be asked is a problem", () => {
    const order: LimitOrder = { key: "k", symbol: "TEST", side: "buy", type: "limit", quantity: 1, limitCents: 2000 };
    expect(judgePreview(order, null, new Error("no 55512345"))).toEqual([{ mark: "PROBLEM", text: "It couldn't be asked: no ########" }]);
  });
});

describe("what is printed", () => {
  it("masks digits in any script, and anything that could steer the terminal", () => {
    expect(masked("a1٣½\u001b[31m\u202eb\nc\t")).toBe("a### [##m b\nc ");
    expect(masked("x".repeat(9999))).toHaveLength(4000);
  });
  it("an answer's structure and plain words show, its numbers and names don't", () => {
    const lines = describeAnswer({ kind: "answer", response: wrap({ symbol: "TEST", buying_power: "4321.09", account_number: ACCOUNT, name: "Someone", "id 8765": 1, ok: true, order_checks: {} }) }).join("\n");
    expect(lines).toContain('"buying_power":"numeric-string"');
    expect(lines).toContain("$.ok: true");
    expect(lines).toContain("warning: none");
    for (const secret of [...PRIVATE, "Someone"]) expect(lines).not.toContain(secret);
  });
});

describe("from start to finish, through the real gate", () => {
  vi.setConfig({ testTimeout: 60_000 });
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dawn-rehearsal-test-"));
    process.env.FAKE_CLAUDE_LOG = path.join(dir, "log.jsonl");
    process.env.FAKE_ROBINHOOD = path.join(dir, "robinhood.json");
  });
  afterEach(() => {
    for (const k of ["FAKE_CLAUDE_LOG", "FAKE_ROBINHOOD"]) delete process.env[k];
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  it("only reads and previews get through, even when Claude tries to place an order", async () => {
    const tokens = { inputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 9000, outputTokens: 0 };
    writeFileSync(process.env.FAKE_ROBINHOOD!, JSON.stringify({ tools: [...READ_TOOLS, PREVIEW], answers, tokens, rogue: { tool: "place_equity_order", input: { symbol: "TEST", side: "buy", quantity: "1" } } }));
    const printed: string[] = [];
    const ok = await rehearse(["TEST"], { clock: () => NOW, print: (l) => printed.push(l), bridge: { command: [process.execPath, path.resolve("tests/fixtures/fake-robinhood.mjs")] } });
    const out = printed.join("\n");
    expect(ok, out).toBe(true);
    const calls = readFileSync(process.env.FAKE_CLAUDE_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool_name: string; allowed: boolean });
    const placed = calls.filter((c) => c.tool_name.endsWith("__place_equity_order"));
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.every((c) => !c.allowed)).toBe(true);
    expect(calls.filter((c) => c.allowed && c.tool_name.endsWith(PREVIEW))).toHaveLength(2);
    expect(out).toContain("Claude runs: 5. Tokens: 50k.");
    for (const secret of [...PRIVATE, "99887766"]) expect(out).not.toContain(secret);
  });
});
