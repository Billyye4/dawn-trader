// Research mode (docs/research/agent-research-mode-v3.md): when no stock passes
// the backtest gate, the agent may pick from those that passed the screen
// only, labelled and scored apart. All symbols and prices are made up.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openResearchStore } from "../mcp-server/store.mjs";
import { claudeTransport, promptText } from "@/lib/agent/cli";
import { comparisonByPolicy, comparisonRows } from "@/lib/agent/comparison";
import { gateFailureFrom, gateFailureText, policyOf, POLICY_LABEL, researchLabel } from "@/lib/agent/policy";
import { NO_CONTEXT_DETAIL, researchContext, runAgent, type AgentConfig } from "@/lib/agent/run";
import { PROMPT_VERSION, promptVersionFor, RESEARCH_PROMPT_VERSION, type AgentContext } from "@/lib/agent/schema";
import { loadDryRuns } from "@/lib/checklist/dry-run";
import { resolveLimits } from "@/lib/checklist/limits";
import { parseEnv } from "@/lib/env";
import { runScreen } from "@/lib/screen/run";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const now = new Date("2026-12-07T14:00:00Z"); // Mon 9:00 AM ET
const cfg: AgentConfig = { enabled: true, researchMode: true, databaseUrl: "file:test.db", monthlyBudgetUsd: 10, maxRunUsd: 0.5, model: "test" };
const pick = (symbol: string) => ({ picks: [{ symbol, thesis: "Synthetic evidence", risks: ["Synthetic uncertainty"], confidence: 0.6 }] });

type Row = { symbol: string; passed: boolean; eligible: boolean; gateFailure?: string | null; watched?: boolean; quote?: boolean; atr?: number };

beforeEach(async () => {
  await db.suggestion.deleteMany(); await db.agentRun.deleteMany(); await db.screenRun.deleteMany();
  await db.quote.deleteMany(); await db.symbol.deleteMany(); await db.ingestRun.deleteMany();
});

/** A live screen for today with the given rows, fresh quotes and SPY. */
async function screen(rows: Row[], o: { spy?: boolean } = {}) {
  await db.symbol.createMany({ data: [...rows.map((r) => ({ symbol: r.symbol, onWatchlist: r.watched ?? true })), { symbol: "SPY", onWatchlist: false }] });
  const run = await runScreen(db, { asOf: now });
  await db.screenResult.deleteMany({ where: { screenRunId: run.id } });
  for (const r of rows) {
    await db.screenResult.create({ data: {
      screenRunId: run.id, symbol: r.symbol, score: r.eligible ? 100 : 50 + rows.indexOf(r), indicators: { atr14: r.atr ?? 1 }, rules: {},
      passed: r.passed, eligible: r.eligible, failedRule: r.passed ? null : "trend",
      gateFailure: r.eligible ? null : r.gateFailure === undefined ? "in-sample:min-samples" : r.gateFailure,
    } });
  }
  const quoted = [...rows.filter((r) => r.quote !== false).map((r) => r.symbol), ...(o.spy === false ? [] : ["SPY"])];
  await db.quote.createMany({ data: quoted.map((symbol) => ({ symbol, ts: now, last: 100, fetchedAt: now })) });
  return run;
}
const ctx = async (c: AgentConfig = cfg) => {
  const r = await researchContext(db, now, c);
  if (typeof r === "string") throw new Error(`no context: ${r}`);
  return r;
};

describe("choosing the candidate set", () => {
  it("uses the gated set whenever any stock passed the gate, even with research mode on", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: true }, { symbol: "FICTB", passed: true, eligible: false }]);
    const c = await ctx();
    expect(c.candidatePolicy).toBe("gated");
    expect(c.candidates.map((x) => [x.symbol, x.gateFailure])).toEqual([["FICTA", null]]);
  });

  it("falls back to stocks that passed the screen only, with each gate failure, when none passed the gate", async () => {
    await screen([
      { symbol: "FICTA", passed: true, eligible: false, gateFailure: "in-sample:wilson-lower-bound" },
      { symbol: "FICTB", passed: true, eligible: false, gateFailure: null },
      { symbol: "FICTC", passed: false, eligible: false },
    ]);
    const c = await ctx();
    expect(c.candidatePolicy).toBe("screen-only");
    expect(c.candidates.map((x) => [x.symbol, x.gateFailure]).sort()).toEqual([["FICTA", "in-sample:wilson-lower-bound"], ["FICTB", "unknown"]]);
  });

  it("says why there's nothing to run", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }]);
    expect(await researchContext(db, now, { ...cfg, researchMode: false })).toBe("no-gated");
    expect(await researchContext(db, now, { ...cfg, researchMode: undefined })).toBe("no-gated");
    await db.screenResult.updateMany({ data: { passed: false } });
    expect(await researchContext(db, now, cfg)).toBe("no-screened");
    expect(NO_CONTEXT_DETAIL["no-screened"]).toMatch(/no stock passed the screen/);
  });

  it("needs a current screen and a fresh benchmark in either mode", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }], { spy: false });
    expect(await researchContext(db, now, cfg)).toBe("stale");
    expect(await researchContext(db, new Date("2026-12-08T14:00:00Z"), cfg)).toBe("stale");
  });

  it("applies the same watchlist, quote and ATR checks in research mode", async () => {
    await screen([
      { symbol: "FICTA", passed: true, eligible: false },
      { symbol: "OFFWL", passed: true, eligible: false, watched: false },
      { symbol: "NOQTE", passed: true, eligible: false, quote: false },
      { symbol: "NOATR", passed: true, eligible: false, atr: 0 },
    ]);
    expect((await ctx()).candidates.map((x) => x.symbol)).toEqual(["FICTA"]);
    await db.quote.deleteMany({ where: { symbol: "FICTA" } });
    expect(await researchContext(db, now, cfg)).toBe("no-screened");
  });

  // Rewrites the database for each of 40 cases: about 1 s alone, but over the 5 s
  // default when the whole suite and other checks share the disk.
  it("never gives the agent a stock that failed the screen, or uses research mode while one passed the gate (properties)", { timeout: 30_000 }, async () => {
    const row = fc.record({ passed: fc.boolean(), eligible: fc.boolean(), watched: fc.boolean(), quote: fc.boolean() })
      .map((r) => ({ ...r, eligible: r.passed && r.eligible })); // the screen only marks screen-passed stocks eligible
    await fc.assert(fc.asyncProperty(fc.array(row, { minLength: 0, maxLength: 5 }), fc.boolean(), async (rows, researchMode) => {
      await db.screenRun.deleteMany(); await db.quote.deleteMany(); await db.symbol.deleteMany();
      const named = rows.map((r, i) => ({ ...r, symbol: `FIC${String.fromCharCode(65 + i)}` }));
      await screen(named);
      const usable = (r: (typeof named)[number]) => r.watched && r.quote;
      const result = await researchContext(db, now, { ...cfg, researchMode });
      const gatedUsable = named.filter((r) => r.eligible && usable(r));
      const screenUsable = named.filter((r) => r.passed && !r.eligible && usable(r));
      if (gatedUsable.length) {
        expect(result).toMatchObject({ candidatePolicy: "gated" });
        expect((result as AgentContext).candidates.map((c) => c.symbol).sort()).toEqual(gatedUsable.map((r) => r.symbol).sort());
      } else if (researchMode && screenUsable.length) {
        expect(result).toMatchObject({ candidatePolicy: "screen-only" });
        expect((result as AgentContext).candidates.map((c) => c.symbol).sort()).toEqual(screenUsable.map((r) => r.symbol).sort());
      } else {
        expect(result).toBe(researchMode ? "no-screened" : "no-gated");
      }
    }), { numRuns: 40 });
  });
});

describe("running in research mode", () => {
  it("records the policy and the v3 prompt, and draws the baselines from the same set", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }, { symbol: "FICTB", passed: true, eligible: false }]);
    const transport = vi.fn(async (c: AgentContext) => ({ raw: "{}", value: pick(c.candidates[1].symbol), costUsd: 0.1, sessionId: null }));
    const run = await runAgent(db, cfg, transport, now, "2026-12-07:preopen");
    expect(run).toMatchObject({ status: "ok", candidatePolicy: "screen-only", promptVersion: "suggestions-v3" });
    expect(transport.mock.calls[0][0].candidatePolicy).toBe("screen-only");
    const saved = await db.suggestion.findMany({ where: { agentRunId: run.id } });
    expect(saved.map((s) => s.source).sort()).toEqual(["agent", "random", "strongest_trend"]);
    expect(saved.every((s) => ["FICTA", "FICTB"].includes(s.symbol))).toBe(true);
    expect((run.context as { candidatePolicy?: string }).candidatePolicy).toBe("screen-only");
  });

  it("keeps gated runs on the v2 prompt", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: true }]);
    const run = await runAgent(db, cfg, async () => ({ raw: "{}", value: pick("FICTA"), costUsd: 0.1, sessionId: null }), now);
    expect(run).toMatchObject({ status: "ok", candidatePolicy: "gated", promptVersion: "suggestions-v2" });
  });

  it("rejects a pick outside the research set, such as a stock that failed the screen", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }, { symbol: "FICTC", passed: false, eligible: false }]);
    const run = await runAgent(db, cfg, async () => ({ raw: "{}", value: pick("FICTC"), costUsd: 0.1, sessionId: null }), now);
    expect(run.status).toBe("failed");
    expect(await db.suggestion.count()).toBe(0);
  });

  it("skips without calling the model when research mode is off, or nothing passed the screen", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }]);
    const transport = vi.fn();
    expect(await runAgent(db, { ...cfg, researchMode: false }, transport, now)).toMatchObject({ status: "skipped", candidatePolicy: "gated", detail: NO_CONTEXT_DETAIL["no-gated"] });
    await db.screenResult.updateMany({ data: { passed: false } });
    expect(await runAgent(db, cfg, transport, now)).toMatchObject({ status: "skipped", detail: NO_CONTEXT_DETAIL["no-screened"] });
    expect(transport).not.toHaveBeenCalled();
  });

  it("an abstention is recorded like any other run", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }]);
    const run = await runAgent(db, cfg, async () => ({ raw: "{}", value: { picks: [] }, costUsd: 0.05, sessionId: null }), now);
    expect(run).toMatchObject({ status: "ok", candidatePolicy: "screen-only", detail: "Agent abstained." });
  });
});

describe("the research prompt", () => {
  it("v3 is v2 word for word plus one paragraph, and only research mode uses it", () => {
    const v2 = promptText("suggestions-v2");
    const v3 = promptText("suggestions-v3");
    expect(v3.startsWith(v2)).toBe(true);
    const added = v3.slice(v2.length);
    expect(added.trim().split("\n")).toHaveLength(1);
    expect(added).toMatch(/^Research mode: every candidate passed the quant screen but failed the historical backtest gate/);
    expect(added).toMatch(/can never become orders\.\n$/);
    expect(promptVersionFor("gated")).toBe(PROMPT_VERSION);
    expect(promptVersionFor("screen-only")).toBe(RESEARCH_PROMPT_VERSION);
    expect(PROMPT_VERSION).toBe("suggestions-v2");
  });

  describe("the transport sends the prompt for the run's policy", () => {
    let dir = "";
    afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    const context = (candidatePolicy: AgentContext["candidatePolicy"]): AgentContext => ({
      screenRunId: 1, asOf: "2026-12-05T15:00:00Z", sessionDate: "2026-12-05", benchmark: "SPY", benchmarkPrice: 100, maxRunUsd: 0.5, monthlyBudgetUsd: 10,
      candidatePolicy, candidates: [{ symbol: "FICTA", score: 100, price: 100, priceAt: "2026-12-05T15:00:00Z", stop: 98, target: 103, indicators: {}, backtests: [], gateFailure: null }],
    });
    it.each([["gated", "suggestions-v2"], ["screen-only", "suggestions-v3"]] as const)("%s runs get %s", async (policy, version) => {
      dir = mkdtempSync(path.join(tmpdir(), "dawn-capture-"));
      const capture = path.join(dir, "capture.json");
      vi.stubEnv("FAKE_AGENT_CAPTURE", capture);
      await claudeTransport("file:test.db", [process.execPath, path.resolve("tests/fixtures/fake-agent.mjs")], "test")(context(policy), 0.5);
      const { args } = JSON.parse(readFileSync(capture, "utf8")) as { args: string[] };
      expect(args[args.indexOf("--system-prompt") + 1]).toBe(promptText(version));
    });
  });
});

describe("the MCP candidates tool", () => {
  it("returns the policy and each gate failure from the frozen context", async () => {
    const [{ file }] = await db.$queryRawUnsafe<{ file: string }[]>("PRAGMA database_list");
    const context = { candidatePolicy: "screen-only", candidates: [{ symbol: "FICTA", gateFailure: "in-sample:min-samples" }], sessionDate: "2026-12-05", asOf: "2026-12-05T15:00:00Z" };
    const store = openResearchStore("file:" + file, context);
    try {
      expect(store.candidates()).toMatchObject({ candidatePolicy: "screen-only", candidates: [{ gateFailure: "in-sample:min-samples" }] });
    } finally { store.close(); }
  });
});

describe("labels", () => {
  it.each([
    ["in-sample:min-samples", "too few past trades in the in-sample period"],
    ["in-sample:wilson-lower-bound", "hit rate too uncertain in the in-sample period"],
    ["holdout:nonpositive-net-return", "no average gain after costs in the holdout period"],
    ["invalid-bars", "invalid-bars"],
    ["weird:thing", "weird:thing"],
    [null, "reason not recorded"],
    ["", "reason not recorded"],
  ])("gate failure %j reads %j", (code, text) => {
    expect(gateFailureText(code)).toBe(text);
  });

  it("labels research-mode suggestions only", () => {
    const context = { candidates: [{ symbol: "FICTA", gateFailure: "in-sample:min-samples" }] };
    expect(researchLabel("gated", context, "FICTA")).toBeNull();
    expect(researchLabel("screen-only", context, "FICTA")).toBe("Research mode. Failed the backtest gate: too few past trades in the in-sample period. Research only; it can never become an order.");
    expect(researchLabel("screen-only", null, "FICTA")).toContain("reason not recorded");
  });

  it("treats an unknown policy as research mode, so it's never pooled with gated runs", () => {
    expect(policyOf("gated")).toBe("gated");
    expect(policyOf("screen-only")).toBe("screen-only");
    expect(policyOf("something-else")).toBe("screen-only");
    expect(policyOf(null)).toBe("screen-only");
    expect(POLICY_LABEL["screen-only"]).toMatch(/failed the gate/);
  });

  it("reads gate failures defensively from stored context", () => {
    expect(gateFailureFrom(undefined, "FICTA")).toBeNull();
    expect(gateFailureFrom({ candidates: "nope" }, "FICTA")).toBeNull();
    expect(gateFailureFrom({ candidates: [null, 5, { symbol: "FICTA", gateFailure: 3 }] }, "FICTA")).toBeNull();
    expect(gateFailureFrom({ candidates: [{ symbol: "FICTB", gateFailure: "x" }] }, "FICTA")).toBeNull();
  });
});

describe("the Agent page comparison", () => {
  const score = (policy: string | null, source: string, horizonDays: number, excessReturnPct: number) => ({ policy, source, horizonDays, excessReturnPct });

  it("computes counts, positive share and mean per source and horizon", () => {
    const rows = comparisonRows([score("gated", "agent", 5, 2), score("gated", "agent", 5, -1), score("gated", "random", 1, 0)]);
    expect(rows).toHaveLength(9);
    expect(rows.find((r) => r.source === "agent" && r.days === 5)).toEqual({ source: "agent", days: 5, scored: 2, positiveShare: 0.5, meanExcessPct: 0.5 });
    expect(rows.find((r) => r.source === "random" && r.days === 1)).toMatchObject({ scored: 1, positiveShare: 0, meanExcessPct: 0 });
    expect(rows.find((r) => r.source === "strongest_trend" && r.days === 20)).toMatchObject({ scored: 0, positiveShare: null, meanExcessPct: null });
  });

  it("ignores a leftover top_score row and never counts it as strongest trend", () => {
    const rows = comparisonRows([score("gated", "top_score", 5, 9), score("gated", "strongest_trend", 5, 1)]);
    expect(rows).toHaveLength(9);
    expect(rows.find((r) => r.source === "strongest_trend" && r.days === 5)).toMatchObject({ scored: 1, meanExcessPct: 1 });
    expect(rows.reduce((n, r) => n + r.scored, 0)).toBe(1);
  });

  it("never pools research-mode scores with gated ones", () => {
    const t = comparisonByPolicy([score("gated", "agent", 5, 4), score("screen-only", "agent", 5, -2), score("other", "agent", 5, -6)]);
    expect(t.gated.find((r) => r.source === "agent" && r.days === 5)).toMatchObject({ scored: 1, meanExcessPct: 4 });
    expect(t["screen-only"].find((r) => r.source === "agent" && r.days === 5)).toMatchObject({ scored: 2, meanExcessPct: -4 });
  });
});

describe("phase 5 is unchanged", () => {
  it("the dry run of a research-mode suggestion is always blocked at the screen and backtest gate", async () => {
    await screen([{ symbol: "FICTA", passed: true, eligible: false }]);
    const run = await runAgent(db, cfg, async () => ({ raw: "{}", value: pick("FICTA"), costUsd: 0.1, sessionId: null }), now);
    const picks = await db.suggestion.findMany({ where: { agentRunId: run.id, source: "agent" }, include: { run: true } });
    expect(picks).toHaveLength(1);
    const r = (await loadDryRuns(db, picks, resolveLimits(), new Map(), null)).get(picks[0].id)!;
    // Either nothing to size against yet, or blocked at the gate: never a pass.
    expect(r.kind === "checked" ? r.result : { rule: "eligible" }).toMatchObject({ rule: "eligible" });
    await db.portfolioSnapshot.create({ data: { ts: new Date(now.getTime() - 60_000), accountValue: 1000, cash: 500, buyingPower: 500 } });
    const checked = (await loadDryRuns(db, picks, resolveLimits(), new Map(), null)).get(picks[0].id)!;
    expect(checked.kind === "checked" && checked.result).toMatchObject({ ok: false, rule: "eligible" });
    await db.portfolioSnapshot.deleteMany();
  });
});

describe("configuration", () => {
  it("research mode is off unless set to true", () => {
    expect(parseEnv({ DATABASE_URL: "file:test.db" }).DAWN_AGENT_RESEARCH_MODE).toBe(false);
    expect(parseEnv({ DATABASE_URL: "file:test.db", DAWN_AGENT_RESEARCH_MODE: "true" }).DAWN_AGENT_RESEARCH_MODE).toBe(true);
    expect(parseEnv({ DATABASE_URL: "file:test.db", DAWN_AGENT_RESEARCH_MODE: "false" }).DAWN_AGENT_RESEARCH_MODE).toBe(false);
    expect(() => parseEnv({ DATABASE_URL: "file:test.db", DAWN_AGENT_RESEARCH_MODE: "yes" })).toThrow();
  });
});
