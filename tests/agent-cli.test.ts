import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { claudeTransport } from "@/lib/agent/cli";
import { validatePicks, type AgentContext } from "@/lib/agent/schema";
const context: AgentContext = {
  screenRunId: 1, asOf: "2026-12-05T15:00:00Z", sessionDate: "2026-12-05",
  benchmark: "SPY", benchmarkPrice: 100, maxRunUsd: 0.5, monthlyBudgetUsd: 10,
  candidates: [{ symbol: "FICTA", score: 100, price: 100, priceAt: "2026-12-05T15:00:00Z",
    stop: 98, target: 103, indicators: {}, backtests: [] }],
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
