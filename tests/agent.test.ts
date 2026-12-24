import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/db";
import { runScreen } from "@/lib/screen/run";
import { runAgent, baselineIndices, scheduledAgentKey, type AgentConfig } from "@/lib/agent/run";
import { budgetUsage } from "@/lib/agent/budget";
import { PROMPT_VERSION, validatePicks, type AgentContext } from "@/lib/agent/schema";
import { AgentCliError, cliArguments, promptText } from "@/lib/agent/cli";
import { parseEnv } from "@/lib/env";
import { turnOn } from "@/lib/kill-switch";
import { STOPPED_DETAIL, STOPPED_MID_RUN_DETAIL } from "@/lib/agent/run";
const { db, close } = testDb();
afterAll(close);
const now = new Date("2026-12-07T14:00:00Z");
const cfg: AgentConfig = { enabled: true, databaseUrl: "file:test.db", monthlyBudgetUsd: 10, maxRunUsd: 0.5, model: "test" };
const output = { picks: [{ symbol: "FICTA", thesis: "Synthetic evidence", risks: ["Synthetic uncertainty"], confidence: 0.6 }] };
const reply = () => ({ raw: JSON.stringify(output), value: output, costUsd: 0.1, sessionId: "fixture-session" });
const fake = vi.fn(async () => reply());
beforeEach(async () => {
  fake.mockClear();
  await db.killSwitchChange.deleteMany();
  await db.agentRun.deleteMany(); await db.screenRun.deleteMany();
  await db.quote.deleteMany(); await db.bar.deleteMany(); await db.symbol.deleteMany(); await db.ingestRun.deleteMany();
});
async function candidates() {
  await db.symbol.createMany({ data: [{ symbol: "FICTA" }, { symbol: "FICTB" }, { symbol: "SPY", onWatchlist: false }] });
  const screen = await runScreen(db, { asOf: now });
  await db.screenResult.updateMany({ where: { screenRunId: screen.id }, data: { eligible: true, passed: true, indicators: { atr14: 1 } } });
  await db.quote.createMany({ data: ["FICTA", "FICTB", "SPY"].map(symbol => ({
    symbol, ts: now, last: 100, fetchedAt: now,
  })) });
  return screen;
}
describe("agent schema and configuration", () => {
  it("rejects out-of-pool, duplicate, extra order fields and malformed proposals", () => {
    expect(() => validatePicks(output, ["FICTB"])).toThrow();
    expect(() => validatePicks({ picks: [output.picks[0], output.picks[0]] }, ["FICTA"])).toThrow();
    expect(() => validatePicks({ picks: [{ ...output.picks[0], quantity: 100 }] }, ["FICTA"])).toThrow();
    expect(() => validatePicks({ picks: [{ ...output.picks[0], confidence: NaN }] }, ["FICTA"])).toThrow();
    expect(validatePicks({ picks: [] }, ["FICTA"])).toEqual([]);
    expect(parseEnv({ DATABASE_URL: "file:test.db", DAWN_AGENT_ENABLED: "false" }).DAWN_AGENT_ENABLED).toBe(false);
    expect(() => parseEnv({ DATABASE_URL: "file:test.db", DAWN_AGENT_MAX_RUN_USD: "-1" })).toThrow();
  });
  it("restricts CLI tools, MCP servers, persistence and per-run budget", () => {
    const args = cliArguments("settings", "mcp", 0.5, "test", "SYSTEM");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("SYSTEM");
    // The plan's limits are only in the line-by-line output, which needs --verbose.
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args).toContain("--verbose");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.5");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--allowedTools") + 1]).not.toMatch(/robinhood|place|Bash/);
  });
  it("v2 is the live prompt version and keeps v1's wording, changing only how it is delivered", () => {
    expect(PROMPT_VERSION).toBe("suggestions-v2");
    expect(promptText()).toBe(promptText("suggestions-v1"));
  });
  it("random baselines reproduce and scheduled slots follow ET and weekends", () => {
    expect(baselineIndices(5, 123, 10)).toEqual(baselineIndices(5, 123, 10));
    expect(new Set(baselineIndices(5, 123, 100)).size).toBe(5);
    expect(scheduledAgentKey(new Date("2026-12-07T13:29:00Z"))).toBeNull();
    expect(scheduledAgentKey(new Date("2026-12-07T13:30:00Z"))).toBe("2026-12-07:preopen");
    expect(scheduledAgentKey(new Date("2026-12-07T17:30:00Z"))).toBe("2026-12-07:midday");
    expect(scheduledAgentKey(new Date("2026-12-06T14:00:00Z"))).toBeNull();
  });
});
describe("audited suggestions-only runner", () => {
  it("skips disabled, demo and empty runs without touching the model", async () => {
    expect((await runAgent(db, { ...cfg, enabled: false }, fake, now)).status).toBe("skipped");
    expect((await runAgent(db, { ...cfg, databaseUrl: "file:demo.db" }, fake, now)).status).toBe("skipped");
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    expect(fake).not.toHaveBeenCalled();
  });
  it("requires fresh candidate and benchmark prices", async () => {
    await candidates();
    await db.quote.deleteMany({ where: { symbol: "SPY" } });
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    expect(fake).not.toHaveBeenCalled();
  });
  it("atomically logs validated agent/strongest-trend/random triplets and exact model cost", async () => {
    await candidates();
    const run = await runAgent(db, cfg, fake, now);
    expect(run).toMatchObject({ status: "ok", costUsd: 0.1, sessionId: "fixture-session", runningSlot: null });
    const suggestions = await db.suggestion.findMany({ where: { agentRunId: run.id } });
    expect(suggestions.map(s => s.source).sort()).toEqual(["agent", "random", "strongest_trend"]);
    expect(suggestions.every(s => s.status === "proposed")).toBe(true);
    expect(suggestions.every(s => s.stop === 98 && s.target === 103)).toBe(true);
    expect((await budgetUsage(db, now)).agentUsd).toBeCloseTo(0.1);
  });
  describe("usage", () => {
    const usage = { tokens: { input: 5, cacheWrite: 700, cacheRead: 9000, output: 60 }, plan: [{ window: "five_hour" as const, usedPct: 12, resetsAt: new Date(now.getTime() + 3_600_000), readAt: now }] };
    const stored = { inputTokens: 5, cacheWriteTokens: 700, cacheReadTokens: 9000, outputTokens: 60 };
    beforeEach(async () => { await db.planLimit.deleteMany(); });
    it("stores a finished run's tokens and plan reading", async () => {
      await candidates();
      const reply = { raw: JSON.stringify(output), value: output, costUsd: 0.1, sessionId: null, usage };
      expect(await runAgent(db, cfg, async () => reply, now)).toMatchObject({ status: "ok", ...stored });
      expect(await db.planLimit.findMany()).toMatchObject([{ window: "five_hour", usedPct: 12 }]);
    });
    it("stores a failed run's too, whether the CLI or its answer was at fault", async () => {
      await candidates();
      const error = new AgentCliError("Agent CLI timed out.");
      error.usage = usage;
      expect(await runAgent(db, cfg, async () => { throw error; }, now)).toMatchObject({ status: "failed", costUsd: null, ...stored });
      expect(await db.planLimit.count()).toBe(1);
      await db.agentRun.deleteMany();
      expect(await runAgent(db, cfg, async () => ({ raw: "{}", value: {}, costUsd: 0.1, sessionId: null, usage }), now)).toMatchObject({ status: "failed", costUsd: 0.1, ...stored });
    });
    it("leaves the tokens empty when a run reports none", async () => {
      await candidates();
      expect((await runAgent(db, cfg, fake, now)).inputTokens).toBeNull();
    });
  });
  describe("the strongest-trend comparison", () => {
    // Alphabetical order is A, B, C; by trend strength it's C (3), A (2), B (1).
    const SMA: Record<string, number> = { FICTA: 98, FICTB: 99, FICTC: 97 };
    async function three(symbols = Object.keys(SMA)) {
      await db.symbol.createMany({ data: [...symbols.map(symbol => ({ symbol })), { symbol: "SPY", onWatchlist: false }] });
      const screen = await runScreen(db, { asOf: now });
      for (const symbol of symbols) {
        await db.screenResult.updateMany({ where: { screenRunId: screen.id, symbol }, data: { eligible: true, passed: true, score: 100, indicators: { atr14: 1, sma50: SMA[symbol] } } });
      }
      await db.quote.createMany({ data: [...symbols, "SPY"].map(symbol => ({ symbol, ts: now, last: 100, fetchedAt: now })) });
    }
    const picking = (...symbols: string[]) => vi.fn(async (context: AgentContext) => ({ raw: JSON.stringify(context.candidates.map(c => c.symbol)), costUsd: 0.1, sessionId: null,
      value: { picks: symbols.map(symbol => ({ ...output.picks[0], symbol })) } }));
    const saved = async (agentRunId: number, source: string) =>
      (await db.suggestion.findMany({ where: { agentRunId, source }, orderBy: { pairIndex: "asc" } })).map(s => s.symbol);

    it("is the strongest stock, not the first one alphabetically (the tied top-score bug)", async () => {
      await three();
      const run = await runAgent(db, cfg, picking("FICTB"), now);
      expect(await saved(run.id, "agent")).toEqual(["FICTB"]);
      expect(await saved(run.id, "strongest_trend")).toEqual(["FICTC"]);
    });
    it("pairs each further pick with the next strongest stock", async () => {
      await three();
      const run = await runAgent(db, cfg, picking("FICTB", "FICTA"), now);
      expect(await saved(run.id, "strongest_trend")).toEqual(["FICTC", "FICTA"]);
      await db.agentRun.deleteMany();
      const all = await runAgent(db, cfg, picking("FICTA", "FICTB", "FICTC"), now);
      expect(await saved(all.id, "strongest_trend")).toEqual(["FICTC", "FICTA", "FICTB"]);
      expect(await saved(all.id, "random")).toHaveLength(3);
    });
    it("carries its own stock's price and levels", async () => {
      await three();
      await db.quote.updateMany({ where: { symbol: "FICTC" }, data: { last: 120 } });
      const run = await runAgent(db, cfg, picking("FICTB"), now);
      expect(await db.suggestion.findFirst({ where: { agentRunId: run.id, source: "strongest_trend" } }))
        .toMatchObject({ symbol: "FICTC", priceAtSuggestion: 120, stop: 118, target: 123, confidence: null });
    });
    it("has to match the agent when only one stock passed", async () => {
      await three(["FICTB"]);
      const run = await runAgent(db, cfg, picking("FICTB"), now);
      for (const source of ["agent", "strongest_trend", "random"]) expect(await saved(run.id, source)).toEqual(["FICTB"]);
    });
    it("gives the agent no hint: its list stays in the same order, with no ranking in it", async () => {
      await three();
      const transport = picking("FICTB");
      await runAgent(db, cfg, transport, now);
      const given = transport.mock.calls[0][0].candidates;
      expect(given.map(c => c.symbol)).toEqual(["FICTA", "FICTB", "FICTC"]);
      expect(JSON.stringify(given)).not.toMatch(/strength|strongest/i);
    });
    it("still saves the run when a stock's average is missing, ranking that stock last", async () => {
      await three();
      await db.screenResult.updateMany({ where: { symbol: "FICTC" }, data: { indicators: { atr14: 1 } } });
      const run = await runAgent(db, cfg, picking("FICTA", "FICTB", "FICTC"), now);
      expect(run.status).toBe("ok");
      expect(await saved(run.id, "strongest_trend")).toEqual(["FICTA", "FICTB", "FICTC"]);
    });
  });
  it("rejects invalid output without partial suggestions, while retaining known usage", async () => {
    await candidates();
    const run = await runAgent(db, cfg, async () => ({ ...reply(), value: { picks: [{ ...output.picks[0], symbol: "EVIL" }] } }), now);
    expect(run.status).toBe("failed");
    expect(run.costUsd).toBe(0.1);
    expect(await db.suggestion.count()).toBe(0);
  });
  it("retains the reservation and blocks follow-up calls after unknown-cost failure", async () => {
    await candidates();
    const run = await runAgent(db, cfg, async () => { throw new Error("timeout"); }, now);
    expect(run).toMatchObject({ status: "failed", costUsd: null, reservedCents: 50 });
    expect((await budgetUsage(db, now)).unknownAgent).toBe(true);
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    expect(fake).not.toHaveBeenCalled();
  });
  it("reserves the maximum run cost rather than estimated cheap usage", async () => {
    await candidates();
    expect((await runAgent(db, { ...cfg, monthlyBudgetUsd: 0.49 }, fake, now)).status).toBe("skipped");
    expect(fake).not.toHaveBeenCalled();
  });
  it("blocks unknown ingest usage and includes known ingest spend", async () => {
    await candidates();
    const ingest = await db.ingestRun.create({ data: { provider: "robinhood", kind: "quotes", startedAt: now, status: "failed" } });
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    await db.ingestRun.update({ where: { id: ingest.id }, data: { costUsd: 9.6 } });
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    expect(fake).not.toHaveBeenCalled();
  });
  it("does not let a second request start while a reserved run is active", async () => {
    await candidates();
    let release!: () => void;
    const slow = vi.fn(async () => { await new Promise<void>(r => { release = r; }); return reply(); });
    const first = runAgent(db, cfg, slow, now);
    await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
    expect((await runAgent(db, cfg, fake, now)).status).toBe("skipped");
    // A scheduled slot that finds the agent busy is left open rather than spent on a skip.
    expect((await runAgent(db, cfg, fake, now, "busy-slot")).status).toBe("running");
    expect(await db.agentRun.findUnique({ where: { scheduleKey: "busy-slot" } })).toBeNull();
    release(); expect((await first).status).toBe("ok");
    expect(fake).not.toHaveBeenCalled();
    expect((await runAgent(db, cfg, fake, now, "busy-slot")).status).toBe("ok");
    expect(fake).toHaveBeenCalledOnce();
  });
  it("valid abstention writes no suggestions; repeated scheduled slots do not call again", async () => {
    await candidates();
    const abstain = vi.fn(async () => ({ ...reply(), value: { picks: [] } }));
    const first = await runAgent(db, cfg, abstain, now, "fixed-slot");
    expect(first.status).toBe("ok");
    expect((await runAgent(db, cfg, abstain, now, "fixed-slot")).id).toBe(first.id);
    expect(abstain).toHaveBeenCalledOnce();
    expect(await db.suggestion.count()).toBe(0);
  });
  it("rejects the whole result if the watchlist changes during model work", async () => {
    await candidates();
    const run = await runAgent(db, cfg, async () => {
      await db.symbol.update({ where: { symbol: "FICTA" }, data: { onWatchlist: false } }); return reply();
    }, now);
    expect(run.status).toBe("failed");
    expect(await db.suggestion.count()).toBe(0);
  });
});

it("resets budget accounting at the ET month boundary while retaining unresolved in-month cost", async () => {
  await db.agentRun.create({ data: { startedAt: new Date("2026-12-31T23:00:00Z"), status: "failed",
    promptVersion: "test", ownerPid: 0, seed: 1, reservedCents: 50 } });
  expect((await budgetUsage(db, new Date("2027-01-01T04:59:00Z"))).unknownAgent).toBe(true);
  expect((await budgetUsage(db, new Date("2027-01-01T05:00:00Z"))).totalUsd).toBe(0);
  expect((await budgetUsage(db, new Date("2027-01-01T05:00:00Z"))).unknownAgent).toBe(false);
});
it("records an over-cap reported bill but refuses every resulting suggestion", async () => {
  await candidates();
  const run = await runAgent(db, cfg, async () => ({ ...reply(), costUsd: 0.75 }), now);
  expect(run.status).toBe("failed");
  expect(run.costUsd).toBe(0.75);
  expect(await db.suggestion.count()).toBe(0);
});

describe("the kill switch", () => {
  const KEY = "2026-12-07:preopen";

  it("stops scheduled and manual runs before the model is called, at no cost", async () => {
    await candidates();
    await turnOn(db, "you", now);
    for (const key of [undefined, KEY]) {
      expect(await runAgent(db, cfg, fake, now, key)).toMatchObject({ status: "skipped", detail: STOPPED_DETAIL, costUsd: 0, reservedCents: 0 });
    }
    expect(fake).not.toHaveBeenCalled();
    expect(await db.suggestion.count()).toBe(0);
  });

  it("uses up a scheduled slot, so turning it off later doesn't start a run", async () => {
    await candidates();
    await turnOn(db, "you", now);
    const skipped = await runAgent(db, cfg, fake, now, KEY);
    await db.killSwitchChange.create({ data: { at: now, on: false, source: "you" } });
    expect((await runAgent(db, cfg, fake, now, KEY)).id).toBe(skipped.id);
    expect(fake).not.toHaveBeenCalled();
    expect((await runAgent(db, cfg, fake, now)).status).toBe("ok"); // a manual run works again
  });

  it("turned on during a run: no suggestions are saved, the cost is kept, and nothing is left blocked", async () => {
    await candidates();
    const run = await runAgent(db, cfg, async () => { await turnOn(db, "you", now); return reply(); }, now, KEY);
    expect(run).toMatchObject({ status: "failed", detail: STOPPED_MID_RUN_DETAIL, costUsd: 0.1, runningSlot: null });
    expect(await db.suggestion.count()).toBe(0);
    expect((await budgetUsage(db, now)).agentUsd).toBe(0.1);
  });

  it("turned on after the first check, while the run is being set up: still stops it", async () => {
    await candidates();
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== "$transaction") return Reflect.get(target, key);
        return async (work: never) => { await turnOn(target, "you", now); return target.$transaction(work); };
      },
    });
    expect(await runAgent(racing, cfg, fake, now)).toMatchObject({ status: "skipped", detail: STOPPED_DETAIL });
    expect(fake).not.toHaveBeenCalled();
  });

  it("stops runs when it can't be read", async () => {
    await candidates();
    const unreadable = new Proxy(db, { get: (t, k) => (k === "killSwitchChange" ? { findFirst: async () => { throw new Error("no such table"); } } : Reflect.get(t, k)) });
    expect(await runAgent(unreadable, cfg, fake, now)).toMatchObject({ status: "skipped", detail: STOPPED_DETAIL });
    expect(fake).not.toHaveBeenCalled();
  });
});
