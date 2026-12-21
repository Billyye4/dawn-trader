import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { START_MESSAGE, claudeTransport } from "@/lib/agent/cli";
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
