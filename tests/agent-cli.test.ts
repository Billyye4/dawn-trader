import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TURNS, PREFLIGHT_MODEL, RUN_TIMEOUT_MS, START_MESSAGE, checkAgentCli, claudeTransport, cliArguments, outputJsonSchema, promptText } from "@/lib/agent/cli";
import { validatePicks, type AgentContext } from "@/lib/agent/schema";
const context: AgentContext = {
  screenRunId: 1, asOf: "2026-12-05T15:00:00Z", sessionDate: "2026-12-05",
  benchmark: "SPY", benchmarkPrice: 100, maxRunUsd: 0.5, monthlyBudgetUsd: 10, candidatePolicy: "gated",
  candidates: [{ symbol: "FICTA", score: 100, price: 100, priceAt: "2026-12-05T15:00:00Z",
    stop: 98, target: 103, indicators: {}, backtests: [], gateFailure: null }],
};
afterEach(() => vi.unstubAllEnvs());
const transport = () => claudeTransport("file:test.db", [process.execPath, path.resolve("tests/fixtures/fake-agent.mjs")], "test");
it("runs the real gate in a fake Claude process, denying order and shell calls", async () => {
  const reply = await transport()(context, 0.5);
  expect(reply.costUsd).toBe(0.02);
  expect(validatePicks(reply.value, ["FICTA"])).toHaveLength(1);
});
it("refuses a valid-looking CLI result when the gate was skipped", async () => {
  vi.stubEnv("FAKE_AGENT_MODE", "skip-gate");
  await expect(transport()(context, 0.5)).rejects.toThrow("gate was not verified");
});
it("refuses a nonzero CLI exit even with a valid-looking JSON envelope", async () => {
  vi.stubEnv("FAKE_AGENT_MODE", "exit-error");
  await expect(transport()(context, 0.5)).rejects.toThrow("exited");
});
it("never accepts fabricated formatting as a valid structured proposal", async () => {
  vi.stubEnv("FAKE_AGENT_MODE", "malformed");
  const reply = await transport()(context, 0.5);
  expect(() => validatePicks(reply.value, ["FICTA"])).toThrow();
});
it("sends the v2 prompt as the system prompt and only a one-line start message on stdin", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-capture-"));
  try {
    vi.stubEnv("FAKE_AGENT_CAPTURE", path.join(dir, "capture.json"));
    await transport()(context, 0.5);
    const { args, stdin } = JSON.parse(readFileSync(path.join(dir, "capture.json"), "utf8")) as { args: string[]; stdin: string };
    const v2 = readFileSync(path.resolve("agent/prompts/suggestions-v2.txt"), "utf8");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe(v2);
    expect(stdin).toBe(START_MESSAGE);
    expect(stdin).not.toContain("\n");
    expect(stdin).not.toContain("read-only research agent");
    for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.5");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("room for a longer watchlist", () => {
  it("allows 30 turns and 5 minutes, and leaves the cost cap to the caller", () => {
    expect([MAX_TURNS, RUN_TIMEOUT_MS]).toEqual([30, 5 * 60_000]);
    const args = cliArguments("s", "m", 0.5, "test", "SYSTEM");
    expect(args[args.indexOf("--max-turns") + 1]).toBe("30");
    expect(args.filter((a) => a === "--max-turns")).toHaveLength(1);
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.5");
  });

  it("stops a run only at that time limit", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      await transport()(context, 0.5);
      expect(timer.mock.calls.map((c) => c[1]).filter((ms) => (ms ?? 0) >= 60_000)).toEqual([RUN_TIMEOUT_MS]);
    } finally { timer.mockRestore(); }
  });

  it("is enough turns to read the candidates, then the history and record of 9 stocks one at a time", () => {
    expect(MAX_TURNS).toBeGreaterThanOrEqual(1 + 9 * 2 + 1 + 1);
  });

  it("passes a run with 19 candidates, the most in two years of stored prices, through unchanged", async () => {
    const symbols = Array.from({ length: 19 }, (_, i) => `FIC${String.fromCharCode(65 + i)}`);
    const reply = await transport()({ ...context, candidates: symbols.map((symbol) => ({ ...context.candidates[0], symbol })) }, 0.5);
    expect(validatePicks(reply.value, symbols).map((p) => p.symbol)).toEqual(["FICA"]);
  });
});

// 2026-12-21: the first live run failed because the CLI couldn't compile zod 4's default
// draft 2020-12 output schema. The fake CLI now refuses such a schema the way the real one does.
describe("the output schema the CLI validates against", () => {
  it("is JSON Schema draft-07 and still describes the picks", () => {
    const schema = JSON.parse(outputJsonSchema());
    expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(JSON.stringify(schema)).not.toContain("2020-12");
    expect(schema.properties.picks.type).toBe("array");
    expect(schema.properties.picks.items.required).toEqual(expect.arrayContaining(["symbol", "thesis", "risks", "confidence"]));
    const args = cliArguments("s", "m", 0.5, "test", "SYSTEM");
    expect(args[args.indexOf("--json-schema") + 1]).toBe(outputJsonSchema());
  });
  it("names the CLI's exit code when it prints nothing", async () => {
    vi.stubEnv("FAKE_AGENT_MODE", "silent-exit");
    await expect(transport()(context, 0.5)).rejects.toThrow("no valid cost/result envelope (CLI exit code 1)");
  });
});

describe("the free CLI check", () => {
  const fake = [process.execPath, path.resolve("tests/fixtures/fake-agent.mjs")];
  it("passes when the CLI accepts every argument and stops at the made-up model at no cost", async () => {
    expect(await checkAgentCli("file:test.db", fake)).toEqual({ ok: true, detail: expect.stringContaining("at no cost") });
  });
  it("sends the agent's own arguments, with the made-up model and a tiny budget", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-capture-"));
    try {
      vi.stubEnv("FAKE_AGENT_CAPTURE", path.join(dir, "capture.json"));
      await checkAgentCli("file:test.db", fake);
      const { args, stdin } = JSON.parse(readFileSync(path.join(dir, "capture.json"), "utf8")) as { args: string[]; stdin: string };
      expect(args[args.indexOf("--model") + 1]).toBe(PREFLIGHT_MODEL);
      expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.01");
      expect(args[args.indexOf("--json-schema") + 1]).toBe(outputJsonSchema());
      expect(args[args.indexOf("--system-prompt") + 1]).toBe(promptText("suggestions-v3"));
      const real = cliArguments("S", "M", 0.01, PREFLIGHT_MODEL, "P");
      expect(args.filter(a => a.startsWith("--"))).toEqual(real.filter(a => a.startsWith("--")));
      expect(stdin).toBe(START_MESSAGE);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("shows the CLI's first error line when it refuses the arguments", async () => {
    const refusing = [process.execPath, "-e", "process.stderr.write('\\nError: unknown option --bogus\\nmore\\n'); process.exit(1)", "--"];
    expect(await checkAgentCli("file:test.db", refusing)).toEqual({ ok: false, detail: "The CLI refused the agent's arguments (exit code 1): Error: unknown option --bogus" });
    vi.stubEnv("FAKE_AGENT_MODE", "silent-exit");
    expect((await checkAgentCli("file:test.db", fake)).detail).toBe("The CLI refused the agent's arguments (exit code 1): no message");
  });
  it.each([
    ["preflight-costs", "reported $0.01"],
    ["preflight-accepts", "accepted a model name that shouldn't exist"],
    ["preflight-other-error", "stopped for another reason: Not logged in"],
  ])("fails safe in mode %s", async (mode, text) => {
    vi.stubEnv("FAKE_AGENT_MODE", mode);
    const check = await checkAgentCli("file:test.db", fake);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(text);
  });
  it("reports a CLI that can't start", async () => {
    expect(await checkAgentCli("file:test.db", "dawn-no-such-cli-binary")).toEqual({ ok: false, detail: expect.stringContaining("could not start") });
  });
  it("cuts a very long error line", async () => {
    const long = [process.execPath, "-e", "process.stderr.write('x'.repeat(5000)); process.exit(1)", "--"];
    expect((await checkAgentCli("file:test.db", long)).detail.length).toBeLessThan(400);
  });
});
