// One order call through the Claude CLI: what counts as an answer, what proves
// it was never made, and that everything else is "unknown". The real hooks run;
// Claude and Robinhood are made up.

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_ORDER_PROMPT, bridgeExplore, bridgeOrder, bridgeRead, type BridgeOptions } from "@/lib/broker/cli-bridge";
import { HIDDEN_TOOLS, ORDER_TOOLS, READ_TOOLS } from "@/lib/broker/tools";
import { CliOutputReader } from "@/lib/claude-usage/read";

// Each of these starts several processes, which a busy PC does slowly.
vi.setConfig({ testTimeout: 60_000 });

const PLACE = "mcp__robinhood-trading__place_equity_order";
/** Different each time, so test runs side by side don't see each other's. */
const MINE = randomUUID();
const input = { account_number: "FAKE0003", symbol: "AAA", side: "sell", quantity: "5", market_hours: "regular_hours", type: "stop_market", stop_price: "18.00", time_in_force: "gtc", ref_id: MINE };
const call = { tool: "place_equity_order", input };
const made = { tool_name: PLACE, tool_input: input, tool_response: '{"data":{"order":{"id":"x"}}}' };
const REFUSAL = '{"non_field_errors":["Made up: no."]}';

let dir: string;
const fake = [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "dawn-order-test-"));
  process.env.FAKE_CLAUDE_LOG = path.join(dir, "log.jsonl");
});
afterEach(() => {
  for (const k of ["FAKE_CLAUDE_SCENARIO", "FAKE_CLAUDE_LOG", "DAWN_BRIDGE_LEAN"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function scenario(s: object) {
  const file = path.join(dir, "scenario.json");
  // Runs are counted, so a second one would show.
  rmSync(`${file}.count`, { force: true });
  writeFileSync(file, JSON.stringify({ runs: [s] }));
  process.env.FAKE_CLAUDE_SCENARIO = file;
}
const runs = () => (existsSync(path.join(dir, "scenario.json.count")) ? Number(readFileSync(path.join(dir, "scenario.json.count"), "utf8")) : 0);
const order = async (s: object, options: BridgeOptions = {}) => {
  scenario(s);
  const result = await bridgeOrder(call, { command: fake, ...options });
  expect(runs(), "one order is one run, whatever happens").toBe(1);
  return result;
};

const init = { type: "system", subtype: "init" };
const says = (...content: object[]) => ({ type: "assistant", message: { content } });
const words = says({ type: "text", text: "DONE" });
const done = { type: "result", subtype: "success", is_error: false };

describe("an answer", () => {
  it("is what the tool returned", async () => {
    expect(await order({ calls: [made] })).toEqual({ kind: "answer", response: made.tool_response });
  });
  it("counts even if Claude hangs afterwards", async () => {
    expect(await order({ calls: [made], hangMs: 40_000 }, { timeoutMs: 8_000 })).toEqual({ kind: "answer", response: made.tool_response });
  });
  it("counts even if the run then ends with an error", async () => {
    expect(await order({ calls: [made], isError: true, exitCode: 1 })).toEqual({ kind: "answer", response: made.tool_response });
  });
  it("a failed call gives the error's own text", async () => {
    expect(await order({ calls: [{ tool_name: PLACE, tool_input: input, error: REFUSAL }] })).toEqual({ kind: "failed", error: REFUSAL });
  });
  it("one that was cut off is no answer", async () => {
    expect(await order({ calls: [{ tool_name: PLACE, tool_input: input, error: REFUSAL, interrupted: true }] })).toMatchObject({ kind: "unknown" });
  });
  it("the second of two equal calls never gets through", async () => {
    expect(await order({ calls: [made, made] })).toEqual({ kind: "answer", response: made.tool_response });
    expect(readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).allowed)).toEqual([true, false]);
  });
});

describe("proof that the call was never made", () => {
  it("is a normal run, a whole log without a call, and a gate nobody knocked on", async () => {
    expect(await order({ calls: [] })).toEqual({ kind: "not-made" });
    expect(await order({ calls: [], output: [init, says({ type: "thinking", thinking: "Hm." }), words, done] })).toEqual({ kind: "not-made" });
  });
  it.each<[string, object]>([
    ["the run ended with an error", { calls: [], isError: true }],
    ["the program ended with an error", { calls: [], exitCode: 1 }],
    ["the program ended with an error after a refused call the log doesn't show", { calls: [{ ...made, tool_input: {} }], exitCode: 1, output: [init, words, done] }],
    ["there's no result line", { calls: [], output: [init, words] }],
    ["the log's beginning is missing", { calls: [], output: [words, done] }],
    ["Claude said nothing at all", { calls: [], output: [init, done] }],
    ["the log shows a call the gate never heard of", { calls: [], output: [init, says({ type: "tool_use", name: PLACE }), words, done] }],
    ["the log shows a call without its name", { calls: [], output: [init, says({ type: "tool_use" }), words, done] }],
    ["the log shows a kind of block Dawn doesn't know", { calls: [], output: [init, says({ type: "server_tool_use" }), done] }],
    ["the log shows a tool's result", { calls: [], output: [init, words, { type: "user", message: { content: [{ type: "tool_result" }] } }, done] }],
    ["the log shows a refused permission", { calls: [], output: [init, words, { type: "system", subtype: "permission_denied" }, done] }],
    ["a message has no readable content", { calls: [], output: [init, { type: "assistant", message: {} }, done] }],
    ["a line can't be read", { calls: [], output: [init, words, '{"type":"assist', done] }],
    ["a line isn't an object", { calls: [], output: [init, words, "7", done] }],
    ["a call was changed, so the gate blocked it", { calls: [{ ...made, tool_input: { ...input, quantity: "50" } }] }],
    ["the gate was asked, though the log doesn't say so", { calls: [{ ...made, tool_input: { ...input, quantity: "50" } }], output: [init, words, done] }],
    ["the call ran and nothing was recorded", { calls: [made], noRecord: true }],
    ["the call ran, wasn't recorded, and the log doesn't say so", { calls: [made], noRecord: true, output: [init, words, done] }],
    ["the hooks didn't load", { calls: [made], skipGate: true }],
    ["the hooks didn't load and nothing was recorded", { calls: [made], skipGate: true, noRecord: true }],
  ])("fails when %s", async (_, s) => {
    expect(await order(s)).toMatchObject({ kind: "unknown" });
  });
  it("fails when the run is stopped for taking too long, before or after the call", async () => {
    expect(await order({ calls: [], hangMs: 20_000 }, { timeoutMs: 2_000 })).toMatchObject({ kind: "unknown" });
    expect(await order({ calls: [made], noRecord: true, hangMs: 20_000 }, { timeoutMs: 4_000 })).toMatchObject({ kind: "unknown" });
  });
  it("fails when Claude can't be started", async () => {
    expect(await bridgeOrder(call, { command: ["dawn-no-such-claude-binary"] })).toMatchObject({ kind: "unknown", why: expect.stringMatching(/not found/) });
  });
  it("fails on a line too long to read, which could hold a call", () => {
    const read = (long: string) => {
      const r = new CliOutputReader();
      for (const l of [init, words]) r.push(JSON.stringify(l) + "\n");
      r.push(long + "\n");
      r.push(JSON.stringify(done) + "\n");
      return r.provesNoCall();
    };
    expect(read(JSON.stringify(says({ type: "text", text: "short" })))).toBe(true);
    // A run that ended normally still proves nothing without its result line.
    const noResult = new CliOutputReader();
    for (const l of [init, words]) noResult.push(JSON.stringify(l) + "\n");
    expect(noResult.provesNoCall()).toBe(false);
    expect(read(JSON.stringify(says({ type: "text", text: "x".repeat(20_000_000) })))).toBe(false);
  });
  it("holds however the output is cut into pieces", () => {
    const whole = [init, says({ type: "tool_use" }), done].map((l) => JSON.stringify(l) + "\n").join("");
    const without = [init, words, done].map((l) => JSON.stringify(l) + "\n").join("");
    for (const size of [1, 7, 50, 10_000]) {
      const [a, b] = [new CliOutputReader(), new CliOutputReader()];
      for (let i = 0; i < whole.length; i += size) a.push(whole.slice(i, i + size));
      for (let i = 0; i < without.length; i += size) b.push(without.slice(i, i + size));
      expect([a.provesNoCall(), b.provesNoCall()]).toEqual([false, true]);
    }
  });
});

describe("how the run is started", () => {
  async function argsOf(start: (command: string[]) => Promise<unknown>) {
    const capture = path.join(dir, "capture.mjs");
    writeFileSync(capture, [
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));',
      `writeFileSync(${JSON.stringify(path.join(dir, "captured.json"))}, JSON.stringify({ args, settings }));`,
      `await import(${JSON.stringify(pathToFileURL(path.resolve("tests/fixtures/fake-claude.mjs")).href)});`,
    ].join("\n"));
    await start([process.execPath, capture]);
    const { args, settings } = JSON.parse(readFileSync(path.join(dir, "captured.json"), "utf8")) as { args: string[]; settings: { hooks: Record<string, unknown[]> } };
    return { args, settings, value: (flag: string) => args[args.indexOf(flag) + 1] };
  }

  it("allows only the one order tool, and your own deny rules still apply", async () => {
    scenario({ calls: [made] });
    const { args, value, settings } = await argsOf((command) => bridgeOrder(call, { command }));
    expect(value("--allowedTools")).toBe(PLACE);
    expect(value("--permission-mode")).toBe("dontAsk");
    expect(value("--tools")).toBe("");
    expect(value("--system-prompt")).toBe(BRIDGE_ORDER_PROMPT);
    expect(value("--disallowedTools").split(",")).toHaveLength(HIDDEN_TOOLS.length);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--setting-sources");
    expect(settings.hooks.PreToolUse).toMatchObject([{ matcher: "*", hooks: [{ onFailure: "block" }] }]);
    expect(settings.hooks.PostToolUseFailure).toEqual(settings.hooks.PostToolUse);
  });
  it("a read run is set up as before", async () => {
    scenario({ calls: [{ tool_name: "mcp__robinhood-trading__get_accounts", tool_input: {}, tool_response: "ok" }] });
    const { settings } = await argsOf((command) => bridgeRead([{ tool: "get_accounts", input: {} }], { command }));
    expect(Object.keys(settings.hooks).sort()).toEqual(["PostToolUse", "PreToolUse"]);
  });
  it("leaves nothing behind", async () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("dawn-bridge-"));
    await order({ calls: [made] });
    const mine = readdirSync(tmpdir()).filter((f) => f.startsWith("dawn-bridge-") && !before.includes(f));
    // Other test files run at the same time, so only a folder holding this order counts.
    const holds = mine.filter((f) => { try { return readFileSync(path.join(tmpdir(), f, "plan.json"), "utf8").includes(MINE); } catch { return false; } });
    expect(holds).toEqual([]);
  });
});

describe("who may call what", () => {
  it("an order run refuses every other tool, before anything starts", async () => {
    scenario({ calls: [] });
    for (const tool of [...READ_TOOLS, ...HIDDEN_TOOLS, "place_option_order", "", "PLACE_EQUITY_ORDER"]) await expect(bridgeOrder({ tool, input: {} }, { command: fake }), tool).rejects.toThrow(/Not an order tool/);
    expect(runs()).toBe(0);
  });
  it("a read run refuses every order tool, before anything starts", async () => {
    scenario({ calls: [] });
    for (const tool of ORDER_TOOLS) {
      await expect(bridgeRead([{ tool, input: {} }], { command: fake })).rejects.toThrow(/Not a read tool/);
      await expect(bridgeExplore("x", [tool], { command: fake })).rejects.toThrow(/Not a read tool/);
    }
    expect(runs()).toBe(0);
  });
  it("needs the lean run, which starts only Robinhood's server", async () => {
    scenario({ calls: [made] });
    process.env.DAWN_BRIDGE_LEAN = "false";
    await expect(bridgeOrder(call, { command: fake })).rejects.toThrow(/DAWN_BRIDGE_LEAN/);
    expect(runs()).toBe(0);
  });
});
