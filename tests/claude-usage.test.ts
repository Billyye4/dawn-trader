import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import fc from "fast-check";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeTransport, AgentCliError } from "@/lib/agent/cli";
import { bridgeRead } from "@/lib/broker/cli-bridge";
import { addTokens, CliOutputReader, halveTokens, MAX_LINE, NO_TOKENS, type CliUsage, type PlanReading, type TokenCount } from "@/lib/claude-usage/read";
import { savePlanReadings, tokenColumns } from "@/lib/claude-usage/store";
import { highestPct, loadDawnUse, loadPlanLimits, wholePercents, type LimitState, type SpanUse } from "@/lib/dashboard/claude-use";
import { PlanUsageView } from "@/components/shell/PlanUsageView";
import { compactTokens, etSoon } from "@/lib/format";
import { ingestQuotes } from "@/lib/ingest/ingest";
import type { MarketDataProvider } from "@/lib/ingest/types";
import { testDb } from "./helpers/db";

const NOW = new Date("2026-12-23T15:00:00Z"); // Wednesday, 10:00 AM ET
const HOUR = 3_600_000;
const sec = (d: Date) => d.getTime() / 1000;
const later = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const ago = (hours: number) => later(-hours);

const limitsEvent = (five: unknown, week: unknown) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: five, seven_day: week } } });
const FIVE = { utilization: 0.08, resetsAt: sec(later(2)), status: "allowed" };
const WEEK = { utilization: 0.325, resetsAt: sec(later(40)), status: "allowed" };
const MODEL = { inputTokens: 2, cacheCreationInputTokens: 1918, cacheReadInputTokens: 50, outputTokens: 4 };
const resultLine = (extra: object = { modelUsage: { haiku: MODEL } }) => JSON.stringify({ type: "result", total_cost_usd: 0.001, ...extra });

function read(text: string, now = NOW) {
  const r = new CliOutputReader(() => now);
  r.push(text);
  return { result: r.result(), usage: r.usage() };
}

describe("reading a run's output", () => {
  it("finds the result, the tokens and both limits", () => {
    const { result, usage } = read(['{"type":"system"}', limitsEvent(FIVE, WEEK), resultLine()].join("\n") + "\n");
    expect(JSON.parse(result!)).toMatchObject({ type: "result", total_cost_usd: 0.001 });
    expect(usage).toEqual({
      tokens: { input: 2, cacheWrite: 1918, cacheRead: 50, output: 4 },
      plan: [
        { window: "five_hour", usedPct: 8, resetsAt: later(2), readAt: NOW },
        { window: "seven_day", usedPct: 32.5, resetsAt: later(40), readAt: NOW },
      ],
    });
  });

  it("gives the same answer however the output is cut into chunks", () => {
    const text = ['{"type":"system"}', "", limitsEvent(FIVE, WEEK), resultLine()].join("\r\n");
    const whole = read(text);
    fc.assert(fc.property(fc.array(fc.nat(text.length), { maxLength: 12 }), (cuts) => {
      const at = [0, ...cuts.sort((a, b) => a - b), text.length];
      const r = new CliOutputReader(() => NOW);
      for (let i = 1; i < at.length; i++) r.push(text.slice(at[i - 1], at[i]));
      expect({ result: r.result(), usage: r.usage() }).toEqual(whole);
    }));
  });

  it("adds up every model a run used", () => {
    expect(read(resultLine({ modelUsage: { a: MODEL, b: MODEL }, usage: { input_tokens: 1 } })).usage.tokens)
      .toEqual({ input: 4, cacheWrite: 3836, cacheRead: 100, output: 8 });
  });

  it("uses the main model's count when there's no breakdown", () => {
    const usage = { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 };
    for (const modelUsage of [undefined, {}, { a: { inputTokens: "2" } }]) {
      expect(read(resultLine({ modelUsage, usage })).usage.tokens).toEqual({ input: 1, cacheWrite: 2, cacheRead: 3, output: 4 });
    }
  });

  it.each([
    ["no counts at all", {}],
    ["a count missing", { usage: { input_tokens: 1, output_tokens: 2 } }],
    ["a negative count", { usage: { input_tokens: -1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } }],
    ["usage that isn't an object", { usage: "lots", modelUsage: [] }],
  ])("reports unknown tokens for %s", (_, extra) => {
    const { result, usage } = read(resultLine(extra));
    expect(result).not.toBeNull();
    expect(usage.tokens).toBeNull();
  });

  it.each([
    ["the windows are gone", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })],
    ["the event is empty", JSON.stringify({ type: "rate_limit_event" })],
    ["they were renamed", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { hourly: FIVE } } })],
    ["the share is text", limitsEvent({ ...FIVE, utilization: "0.08" }, null)],
    ["the share is negative", limitsEvent({ ...FIVE, utilization: -0.1 }, null)],
    ["the scale became 0 to 100", limitsEvent({ ...FIVE, utilization: 8 }, null)],
    ["there's no reset time", limitsEvent({ utilization: 0.08 }, null)],
    ["the reset has passed", limitsEvent({ ...FIVE, resetsAt: sec(NOW) }, null)],
    ["the reset is in milliseconds", limitsEvent({ ...FIVE, resetsAt: later(2).getTime() }, null)],
  ])("reports no limit when %s", (_, line) => {
    const { result, usage } = read([line, resultLine()].join("\n"));
    expect(usage.plan).toEqual([]);
    expect(result).not.toBeNull();
    expect(usage.tokens).not.toBeNull();
  });

  it("keeps the limit that is there when the other isn't, and one over 100%", () => {
    expect(read(limitsEvent(undefined, { ...WEEK, utilization: 1.04 })).usage.plan)
      .toEqual([{ window: "seven_day", usedPct: 104, resetsAt: later(40), readAt: NOW }]);
  });

  it("keeps the last reading of each limit", () => {
    const text = [limitsEvent(FIVE, WEEK), limitsEvent({ ...FIVE, utilization: 0.09 }, undefined)].join("\n");
    expect(read(text).usage.plan.map((p) => p.usedPct)).toEqual([9, 32.5]);
  });

  it("ignores garbled lines and look-alikes inside other lines", () => {
    const quoted = JSON.stringify({ type: "user", message: { content: resultLine({ total_cost_usd: 99 }) + "\n" + limitsEvent(FIVE, WEEK) } });
    const nested = JSON.stringify({ type: "user", inner: { type: "result" }, text: '"rate_limit_event"' });
    const { result, usage } = read(['{"type":"result"', '["result"]', '"result"', "null", quoted, nested].join("\n"));
    expect(result).toBeNull();
    expect(usage).toEqual({ tokens: null, plan: [] });
  });

  it("skips a line that is too long and reads the ones after it", () => {
    const r = new CliOutputReader(() => NOW);
    const long = () => {
      r.push('{"type":"result","x":"');
      for (let i = 0; i < 3; i++) r.push("a".repeat(MAX_LINE / 2));
      r.push('"}\n');
    };
    long();
    expect(r.result()).toBeNull();
    r.push(resultLine() + "\n");
    long(); // and it can't replace a good one either
    expect(JSON.parse(r.result()!)).toMatchObject({ total_cost_usd: 0.001 });
    expect(r.usage().tokens).not.toBeNull();
  });

  it("isn't fooled by the end of a long line that looks like a result", () => {
    const r = new CliOutputReader(() => NOW);
    r.push("a".repeat(MAX_LINE));
    r.push("a");
    r.push(resultLine({ total_cost_usd: 99 }) + "\n");
    expect(r.result()).toBeNull();
  });
});

const tokenArb = fc.record({ input: fc.nat(1e6), cacheWrite: fc.nat(1e6), cacheRead: fc.nat(1e6), output: fc.nat(1e6) });
describe("counting tokens", () => {
  it("splits a shared run without losing any", () => {
    fc.assert(fc.property(tokenArb, (t) => {
      const [a, b] = halveTokens(t);
      expect(addTokens(a, b)).toEqual(t);
      expect(a!.input - b!.input).toBeLessThanOrEqual(1);
      expect(Math.min(...Object.values(b!))).toBeGreaterThanOrEqual(0);
    }));
    expect(halveTokens(null)).toEqual([null, null]);
  });

  it("treats unknown plus anything as unknown", () => {
    expect(addTokens(null, NO_TOKENS)).toBeNull();
    expect(addTokens(NO_TOKENS, null)).toBeNull();
    expect(tokenColumns(null)).toEqual({ inputTokens: null, cacheWriteTokens: null, cacheReadTokens: null, outputTokens: null });
    expect(tokenColumns({ input: 0, cacheWrite: 1, cacheRead: 2, output: 3 })).toEqual({ inputTokens: 0, cacheWriteTokens: 1, cacheReadTokens: 2, outputTokens: 3 });
  });

  it("writes counts and reset times to read at a glance", () => {
    expect([0, 950, 999, 1000, 61_400, 999_499, 999_500, 1_449_000].map(compactTokens)).toEqual(["0", "950", "999", "1k", "61k", "999k", "1.0M", "1.4M"]);
    expect(etSoon(later(2), NOW)).toBe("12:00 PM ET");
    expect(etSoon(later(24), NOW)).toBe("Thu 10:00 AM ET");
  });
});

describe("usage from real CLI runs, with a fake CLI", () => {
  const Q = "mcp__robinhood-trading__get_equity_quotes";
  const fake = [process.execPath, path.resolve("tests/fixtures/fake-claude.mjs")];
  const call = { tool: "get_equity_quotes", input: { symbols: ["AAA"] } };
  const planned = { tool_name: Q, tool_input: { symbols: ["AAA"] }, tool_response: { account: "SECRET-ACCOUNT" } };
  const soon = () => Math.floor(Date.now() / 1000) + 3600;
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "dawn-usage-test-")); });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const scenario = (value: object) => {
    const file = path.join(dir, "scenario.json");
    writeFileSync(file, JSON.stringify(value));
    vi.stubEnv("FAKE_CLAUDE_SCENARIO", file);
  };

  it("hands over the tokens and limits, and none of the conversation", async () => {
    scenario({ calls: [planned], tokens: MODEL, limits: { five_hour: { utilization: 0.1, resetsAt: soon() } } });
    const seen: CliUsage[] = [];
    const run = await bridgeRead([call], { command: fake, onUsage: (u) => seen.push(u) });
    expect(run.costUsd).toBe(0.0012);
    expect(seen).toHaveLength(1);
    expect(seen[0].tokens).toEqual({ input: 2, cacheWrite: 1918, cacheRead: 50, output: 4 });
    expect(seen[0].plan.map((p) => [p.window, p.usedPct])).toEqual([["five_hour", 10]]);
    expect(JSON.stringify(seen)).not.toContain("SECRET");
  });

  it("reports each run when a missing call needs a second one", async () => {
    scenario({ runs: [{ calls: [], tokens: MODEL }, { calls: [planned], tokens: MODEL }] });
    const seen: CliUsage[] = [];
    await bridgeRead([call], { command: fake, onUsage: (u) => seen.push(u) });
    expect(seen).toHaveLength(2);
  });

  it("reports a run that fails", async () => {
    scenario({ calls: [], tokens: MODEL, exitCode: 1 });
    const seen: CliUsage[] = [];
    await expect(bridgeRead([call], { command: fake, onUsage: (u) => seen.push(u), attempts: 1 })).rejects.toThrow();
    expect(seen.map((u) => u.tokens?.cacheWrite)).toEqual([1918]);
  });

  it("still returns results when the output has no usage in it", async () => {
    scenario({ calls: [planned], output: ["not json", ""] });
    const seen: CliUsage[] = [];
    const run = await bridgeRead([call], { command: fake, onUsage: (u) => seen.push(u) });
    expect(run.results).toHaveLength(1);
    expect(run.costUsd).toBeNull();
    expect(seen).toEqual([{ tokens: null, plan: [] }]);
  });

  const context = { screenRunId: 1, asOf: NOW.toISOString(), sessionDate: "2026-12-23", benchmark: "SPY", benchmarkPrice: 100, maxRunUsd: 0.5, monthlyBudgetUsd: 10,
    candidatePolicy: "gated" as const, candidates: [{ symbol: "AAA", score: 1, price: 10, priceAt: NOW.toISOString(), stop: 9, target: 12, indicators: {}, backtests: [], gateFailure: null }] };
  const agent = () => claudeTransport("file:test.db", [process.execPath, path.resolve("tests/fixtures/fake-agent.mjs")], "test");

  it("gives the agent's usage, and keeps only the result line of what it printed", async () => {
    // The fake prints the gate's marker itself only when the gate runs, as in agent-cli.test.ts.
    const reply = await agent()(context as never, 0.5);
    expect(reply.usage?.tokens).toEqual({ input: 5, cacheWrite: 700, cacheRead: 9000, output: 60 });
    expect(reply.usage?.plan.map((p) => p.usedPct)).toEqual([12, 40]);
    expect(reply.raw).not.toContain("FAKE-CONVERSATION-TEXT");
    expect(JSON.parse(reply.raw)).toMatchObject({ type: "result" });
  });

  it("keeps what a failed agent run reported, without its conversation", async () => {
    vi.stubEnv("FAKE_AGENT_MODE", "no-result");
    const error = await agent()(context as never, 0.5).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentCliError);
    expect((error as AgentCliError).raw).toBeNull();
    expect((error as AgentCliError).usage?.tokens).toBeNull();
    expect((error as AgentCliError).usage?.plan).toHaveLength(2);
  });
});

describe("storing and showing usage", () => {
  const { db, close } = testDb();
  afterAll(close);
  beforeEach(async () => {
    await db.planLimit.deleteMany();
    await db.ingestRun.deleteMany();
    await db.agentRun.deleteMany();
  });
  const reading = (over: Partial<PlanReading> = {}): PlanReading => ({ window: "five_hour", usedPct: 8, resetsAt: later(2), readAt: NOW, ...over });
  const T: TokenCount = { input: 1, cacheWrite: 10, cacheRead: 100, output: 1000 };
  const ingest = (startedAt: Date, over: object = {}) => db.ingestRun.create({ data: { kind: "quotes", provider: "robinhood", status: "ok", startedAt, costUsd: 0.01, ...tokenColumns(T), ...over } });

  it("keeps the newest reading of each limit", async () => {
    await savePlanReadings(db, [reading(), reading({ window: "seven_day", usedPct: 32 })]);
    await savePlanReadings(db, [reading({ usedPct: 5, readAt: ago(1) })]); // an older one arriving late
    await savePlanReadings(db, [reading({ window: "seven_day", usedPct: 33, readAt: later(0.1) })]);
    expect((await db.planLimit.findMany({ orderBy: { window: "asc" } })).map((r) => [r.window, r.usedPct])).toEqual([["five_hour", 8], ["seven_day", 33]]);
  });

  it("never fails the run it came from", async () => {
    const broken = { planLimit: { findUnique: () => Promise.reject(new Error("locked")) } } as never;
    await expect(savePlanReadings(broken, [reading()])).resolves.toBeUndefined();
  });

  const provider = (usage: CliUsage, quotes: () => Promise<never[]>) => {
    const pending = [{ tokens: { ...T, input: 999 }, plan: [] }, usage]; // the first is left over from before the run
    return { name: "robinhood", getQuotes: quotes, drainCost: () => 0.01, drainUsage: () => pending.shift()! } as unknown as MarketDataProvider;
  };
  it.each([
    ["finished", () => Promise.resolve([])],
    ["failed", () => Promise.reject(new Error("down"))],
  ])("stores a %s run's own tokens and its reading", async (_, quotes) => {
    await ingestQuotes(db, { provider: provider({ tokens: T, plan: [reading()] }, quotes), now: NOW, symbols: ["AAA"] });
    expect(await db.ingestRun.findFirstOrThrow()).toMatchObject(tokenColumns(T));
    expect(await db.planLimit.count()).toBe(1);
  });

  it("knows a read limit from one that reset, was never read, or is no longer reported", async () => {
    expect(await loadPlanLimits(db, NOW)).toEqual({ five_hour: { state: "waiting" }, seven_day: { state: "waiting" } });
    await savePlanReadings(db, [reading({ usedPct: 79.4 })]);
    expect((await loadPlanLimits(db, NOW)).five_hour).toEqual({ state: "read", pct: 79, resetsAt: later(2), readAt: NOW, old: false });
    expect((await loadPlanLimits(db, later(1.5))).five_hour).toMatchObject({ old: false });
    expect((await loadPlanLimits(db, later(1.6))).five_hour).toMatchObject({ old: true });
    expect((await loadPlanLimits(db, later(2))).five_hour).toEqual({ state: "reset" });
    await ingest(ago(1));
    expect(await loadPlanLimits(db, later(2))).toEqual({ five_hour: { state: "reset" }, seven_day: { state: "unreported" } });
    await ingest(later(2.1));
    expect((await loadPlanLimits(db, later(3))).five_hour).toEqual({ state: "unreported" });
  });

  it("counts Dawn's tokens in each span, edges included", async () => {
    await ingest(ago(5));
    await ingest(new Date(ago(5).getTime() - 1));
    await ingest(ago(7 * 24));
    await ingest(new Date(ago(7 * 24).getTime() - 1));
    await ingest(new Date("2026-12-01T05:00:00Z")); // midnight ET on the 1st
    await ingest(new Date("2026-12-01T04:59:59Z"));
    await ingest(later(1)); // the future never counts
    const use = await loadDawnUse(db, NOW);
    expect([use.fiveHours, use.sevenDays, use.month].map((s) => s.tokens)).toEqual([1111, 3333, 5555]);
    expect(use.month.valueUsd).toBeCloseTo(0.05);
    expect(use.month.uncounted).toBe(0);
  });

  it("looks back a full week when the month has just begun", async () => {
    const early = new Date("2026-12-02T15:00:00Z");
    await ingest(new Date("2026-11-27T15:00:00Z"));
    const use = await loadDawnUse(db, early);
    expect(use.sevenDays.tokens).toBe(1111);
    expect(use.month.tokens).toBe(0);
  });

  it("says when runs have no count, and doesn't count free ones as missing", async () => {
    const none = tokenColumns(null);
    await ingest(ago(1), none);
    await ingest(ago(1), { ...none, costUsd: 0 });
    let use = await loadDawnUse(db, NOW);
    expect(use.fiveHours).toEqual({ tokens: null, valueUsd: 0.01, uncounted: 1 });
    await ingest(ago(1));
    await ingest(ago(1), { ...none, costUsd: null, status: "failed" });
    await ingest(ago(0), { ...none, costUsd: null, status: "running" });
    use = await loadDawnUse(db, NOW);
    expect(use.fiveHours).toMatchObject({ tokens: 1111, uncounted: 2 });
  });

  it("splits the week by job, the agent included, adding up to 100", async () => {
    await ingest(ago(1), { costUsd: 0.02 });
    await ingest(ago(1), { kind: "portfolio", costUsd: 0.02 });
    await ingest(ago(1), { kind: "earnings", costUsd: 0.01 });
    await ingest(ago(1), { kind: "earnings-check", costUsd: 0.01 });
    await ingest(ago(1), { kind: "research-bars", costUsd: 0.01 });
    await db.agentRun.create({ data: { startedAt: ago(2), status: "ok", promptVersion: "t", ownerPid: 0, seed: 1, costUsd: 0.14, ...tokenColumns(T) } });
    const { jobs, sevenDays } = await loadDawnUse(db, NOW);
    expect(jobs[0]).toEqual({ label: "Agent", percent: 67 });
    expect(jobs.map((j) => j.label).sort()).toEqual(["Account", "Agent", "Earnings", "Prices", "Research"]);
    expect(jobs.reduce((n, j) => n + j.percent, 0)).toBe(100);
    expect(sevenDays.tokens).toBe(6 * 1111);
  });

  it("is empty, not broken, with nothing recorded", async () => {
    const use = await loadDawnUse(db, NOW);
    expect(use.jobs).toEqual([]);
    expect(use.month).toEqual({ tokens: 0, valueUsd: 0, uncounted: 0 });
  });

  it("rounds any shares to whole percentages that add up", () => {
    fc.assert(fc.property(fc.array(fc.double({ min: 0.0001, max: 10, noNaN: true }), { minLength: 1, maxLength: 7 }), (values) => {
      const out = wholePercents(values);
      expect(out.reduce((a, b) => a + b, 0)).toBe(100);
      out.forEach((p, i) => expect(Math.abs(p - (values[i] / values.reduce((a, b) => a + b, 0)) * 100)).toBeLessThan(1));
    }));
    expect(wholePercents([0, 0])).toEqual([0, 0]);
  });
});

describe("the claude_usage migration", () => {
  it("keeps every existing row as it was", () => {
    const root = "prisma/migrations";
    const all = readdirSync(root).filter((f) => /^\d/.test(f)).sort();
    const mine = all.findIndex((f) => f.endsWith("_claude_usage"));
    expect(mine).toBeGreaterThan(0);
    const db = new DatabaseSync(":memory:");
    const apply = (names: string[]) => names.forEach((n) => db.exec(readFileSync(path.join(root, n, "migration.sql"), "utf8")));
    apply(all.slice(0, mine));
    db.exec(`INSERT INTO "IngestRun" (kind, provider, startedAt, status, costUsd) VALUES ('quotes', 'robinhood', '2026-12-01', 'ok', 0.002), ('bars', 'robinhood', '2026-12-02', 'failed', NULL)`);
    db.exec(`INSERT INTO "AgentRun" (startedAt, status, promptVersion, ownerPid, seed, costUsd) VALUES ('2026-12-01', 'ok', 'suggestions-v2', 1, 2, 0.17)`);
    const rows = () => ["IngestRun", "AgentRun"].flatMap((t) => db.prepare(`SELECT * FROM "${t}" ORDER BY id`).all());
    const before = rows();
    apply(all.slice(mine, mine + 1));
    const after = rows();
    expect(after).toHaveLength(3);
    after.forEach((row, i) => {
      expect(row).toMatchObject(before[i]);
      expect(row).toMatchObject({ inputTokens: null, cacheWriteTokens: null, cacheReadTokens: null, outputTokens: null });
    });
    expect(db.prepare('SELECT * FROM "PlanLimit"').all()).toEqual([]);
    db.close();
  });
});

describe("the usage bar", () => {
  const span = (tokens: number | null): SpanUse => ({ tokens, valueUsd: 0, uncounted: 0 });
  const at = (pct: number, old = false): LimitState => ({ state: "read", pct, resetsAt: later(2), readAt: ago(0.1), old });
  const html = (five: LimitState, week: LimitState, tokens: number | null = 61_000) =>
    renderToStaticMarkup(createElement(PlanUsageView, { limits: { five_hour: five, seven_day: week }, dawn: { fiveHours: span(tokens), sevenDays: span(1_400_000) }, now: NOW }));
  const WARNING = "price updates could stop";

  it("shows both percentages, when they reset and Dawn's part", () => {
    const out = html(at(8), at(32));
    expect(out).toContain('aria-label="Claude plan: 5-hour limit 8% used, weekly limit 32% used"');
    expect(out).toContain("Resets 12:00 PM ET · read 6 min ago");
    expect(out).toContain("61k tokens");
    expect(out).toContain("1.4M tokens");
    expect(out).not.toContain(WARNING);
    expect(out).not.toContain("bg-loss");
  });

  it.each([[0, false], [79, false], [80, true], [100, true], [104, true]])("at %i%% warns: %s", (pct, warns) => {
    const out = html(at(pct), at(10));
    expect(out.includes(WARNING)).toBe(warns);
    expect(out.includes("bg-loss")).toBe(warns);
    expect(out).toContain(`${pct}% used`);
    expect(out).toContain(`width:${Math.min(pct, 100)}%`);
    expect(html(at(10), at(pct)).includes(WARNING)).toBe(warns);
  });

  it("never shows a percent it doesn't have", () => {
    const out = html({ state: "reset" }, { state: "unreported" }, null);
    expect(out).toContain("Reset, waiting for a new reading");
    expect(out).toContain("Not reported");
    expect(out).toContain("not counted");
    expect(out).not.toMatch(/\d% used/);
    expect(html({ state: "waiting" }, { state: "waiting" })).toContain("Shows after Dawn&#x27;s next price update");
  });

  it("shows the higher one on a phone, and dims an old reading", () => {
    expect(highestPct({ five_hour: at(8), seven_day: at(32) })).toBe(32);
    expect(highestPct({ five_hour: at(40), seven_day: { state: "reset" } })).toBe(40);
    expect(highestPct({ five_hour: { state: "waiting" }, seven_day: { state: "reset" } })).toBeNull();
    expect(html(at(8, true), at(8))).toContain("opacity-60");
    expect(html(at(8), at(8))).not.toContain("opacity-60");
  });
});
