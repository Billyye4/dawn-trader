import { randomInt } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDemoDatabase } from "@/lib/env";
import { readKillSwitch } from "@/lib/kill-switch";
import { currentScreenRun } from "@/lib/screen/run";
import { levels } from "@/lib/screen/rules";
import { closeMinutes, isTradingDay } from "@/lib/market-calendar";
import { etParts } from "@/lib/worker/schedule";
import { baselineIndices, strongestFirst } from "./baselines";
import { budgetUsage } from "./budget";
import { AgentCliError, type AgentTransport, type AgentReply } from "./cli";
import { promptVersionFor, validatePicks, type AgentContext, type Candidate, type CandidatePolicy } from "./schema";
import { savePlanReadings, tokenColumns } from "@/lib/claude-usage/store";

export interface AgentConfig {
  enabled: boolean; databaseUrl: string; monthlyBudgetUsd: number; maxRunUsd: number; model: string;
  /** Research mode: with no gated candidates, use those that passed the screen only. */
  researchMode?: boolean;
}
const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
/** Logged on a scheduled slot too, so turning the switch off later never starts a paid run by surprise. */
export const STOPPED_DETAIL = "The kill switch is on.";
export const STOPPED_MID_RUN_DETAIL = "The kill switch was turned on during this run; no suggestions saved.";
export const BLOCKED_DETAIL = "Agent busy, usage unresolved, or monthly budget cannot reserve this run.";
class KillSwitchOn extends Error {}
class AgentBusy extends Error {
  constructor() { super("Another agent run is active."); }
}
export { baselineIndices };
/** Why there is no candidate set: no current screen or benchmark, nothing passed the gate, or nothing passed the screen. */
export type NoContext = "stale" | "no-gated" | "no-screened";
export const NO_CONTEXT_DETAIL: Record<NoContext, string> = {
  "stale": "No current eligible candidates with fresh prices and benchmark.",
  "no-gated": "No current eligible candidates with fresh prices and benchmark.",
  "no-screened": "Research mode: no stock passed the screen with a fresh price today.",
};
/**
 * The frozen candidate set. Gated candidates (screen and backtest gate passed) always come
 * first; only when there are none, and research mode is on, does it fall back to the stocks
 * that passed the screen but failed the gate. Both use the same watchlist, quote and ATR checks.
 */
export async function researchContext(db: PrismaClient, now: Date, cfg: AgentConfig): Promise<AgentContext | NoContext> {
  const run = await currentScreenRun(db);
  if (!run || run.kind !== "live" || etParts(run.asOf).date !== etParts(now).date) return "stale";
  const quote = async (symbol: string) => db.quote.findFirst({
    where: { symbol, ts: { gte: new Date(now.getTime() - 60 * 60_000), lte: now } },
    orderBy: { ts: "desc" },
  });
  const benchmark = await quote("SPY");
  if (!benchmark || benchmark.last <= 0) return "stale";
  const build = async (policy: CandidatePolicy): Promise<Candidate[]> => {
    const rows = await db.screenResult.findMany({
      where: policy === "gated" ? { screenRunId: run.id, eligible: true } : { screenRunId: run.id, passed: true, eligible: false },
      orderBy: [{ score: "desc" }, { symbol: "asc" }],
      include: { backtests: true },
    });
    const candidates: Candidate[] = [];
    for (const row of rows) {
      const watched = await db.symbol.findUnique({ where: { symbol: row.symbol } });
      const q = await quote(row.symbol);
      const indicators = row.indicators as { atr14?: number };
      if (!watched?.onWatchlist || !q || !Number.isFinite(indicators.atr14) || indicators.atr14! <= 0) continue;
      const risk = levels(q.last, indicators.atr14!);
      if (risk.stop <= 0) continue;
      candidates.push({ symbol: row.symbol, score: row.score, price: q.last, priceAt: q.ts.toISOString(),
        ...risk, indicators: row.indicators, backtests: row.backtests.map(b => ({
          period: b.period, samples: b.samples, hitRateLow: b.hitRateLow, avgNetReturnPct: b.avgNetReturnPct,
        })), gateFailure: policy === "gated" ? null : row.gateFailure ?? "unknown" });
    }
    return candidates;
  };
  let candidatePolicy: CandidatePolicy = "gated";
  let candidates = await build("gated");
  if (!candidates.length) {
    if (!cfg.researchMode) return "no-gated";
    candidatePolicy = "screen-only";
    candidates = await build("screen-only");
    if (!candidates.length) return "no-screened";
  }
  return { screenRunId: run.id, asOf: now.toISOString(), sessionDate: etParts(now).date, candidatePolicy, candidates, benchmark: "SPY",
    benchmarkPrice: benchmark.last, monthlyBudgetUsd: cfg.monthlyBudgetUsd, maxRunUsd: cfg.maxRunUsd };
}
export async function runAgent(db: PrismaClient, cfg: AgentConfig, transport: AgentTransport,
  now = new Date(), scheduleKey?: string) {
  const seed = randomInt(1, 2_147_483_647);
  let base: Omit<Prisma.AgentRunUncheckedCreateInput, "status"> = { startedAt: now, promptVersion: promptVersionFor("gated"), model: cfg.model, ownerPid: process.pid, seed, scheduleKey };
  const skip = async (detail: string) => {
    try {
      return await db.agentRun.create({ data: { ...base, status: "skipped", finishedAt: now, costUsd: 0, detail } });
    } catch (error) {
      const existing = scheduleKey ? await db.agentRun.findUnique({ where: { scheduleKey } }) : null;
      if (existing) return existing;
      throw error;
    }
  };
  if (scheduleKey) {
    const previous = await db.agentRun.findUnique({ where: { scheduleKey } });
    if (previous) return previous;
  }
  if (isDemoDatabase(cfg.databaseUrl)) return skip("Live agent is disabled in demo mode.");
  if ((await readKillSwitch(db)).on) return skip(STOPPED_DETAIL);
  if (!cfg.enabled) return skip("Agent disabled. Enable DAWN_AGENT_ENABLED to request model runs.");
  if (![cfg.monthlyBudgetUsd, cfg.maxRunUsd].every(n => Number.isFinite(n) && n > 0)) return skip("Invalid agent budget.");
  const context = await researchContext(db, now, cfg);
  if (typeof context === "string") return skip(NO_CONTEXT_DETAIL[context]);
  base = { ...base, promptVersion: promptVersionFor(context.candidatePolicy), candidatePolicy: context.candidatePolicy };
  let run;
  try {
    run = await db.$transaction(async tx => {
      if ((await readKillSwitch(tx)).on) throw new KillSwitchOn();
      if (await tx.agentRun.findUnique({ where: { runningSlot: "live" } })) throw new AgentBusy();
      const usage = await budgetUsage(tx, now);
      if (usage.unknownIngest || usage.unknownAgent) throw new Error("Unresolved Claude usage; settle unknown costs before another run.");
      if (usage.totalUsd + Math.ceil(cfg.maxRunUsd * 100) / 100 > cfg.monthlyBudgetUsd + 1e-9) throw new Error("Monthly agent budget exhausted.");
      return tx.agentRun.create({ data: { ...base, status: "running", runningSlot: "live",
        reservedCents: Math.ceil(cfg.maxRunUsd * 100), screenRunId: context.screenRunId,
        benchmark: context.benchmark, benchmarkPrice: context.benchmarkPrice, context: json(context) } });
    });
  } catch (error) {
    // A scheduled slot stays open while another run is busy, so the next tick can still take it.
    // Its unique scheduleKey is only spent once the slot gets a real answer (ran, or can't afford to).
    if (scheduleKey && error instanceof AgentBusy) {
      const active = await db.agentRun.findUnique({ where: { runningSlot: "live" } });
      if (active) return active;
    }
    return skip(error instanceof KillSwitchOn ? STOPPED_DETAIL : BLOCKED_DETAIL);
  }
  let reply: AgentReply | null = null;
  try {
    reply = await transport(context, cfg.maxRunUsd);
    await savePlanReadings(db, reply.usage?.plan ?? []);
    if (!Number.isFinite(reply.costUsd) || reply.costUsd < 0 || reply.costUsd > cfg.maxRunUsd) throw new Error("Reported agent cost exceeded the run cap.");
    const picks = validatePicks(reply.value, context.candidates.map(c => c.symbol));
    // The agent's picks are distinct candidates, so there's always a strongest[index] to pair with.
    const strongest = strongestFirst(context.candidates);
    const random = baselineIndices(context.candidates.length, seed, picks.length);
    return await db.$transaction(async tx => {
      if ((await readKillSwitch(tx)).on) throw new KillSwitchOn();
      const state = await tx.screenState.findUnique({ where: { kind: "live" } });
      if (state?.runId !== context.screenRunId) throw new Error("The active screen changed during this run.");
      const watched = await tx.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } });
      if (context.candidates.some(c => !watched.some(s => s.symbol === c.symbol))) throw new Error("Watchlist changed during this run.");
      for (const [index, pick] of picks.entries()) {
        const agent = context.candidates.find(c => c.symbol === pick.symbol)!;
        for (const [source, candidate] of [
          ["agent", agent], ["strongest_trend", strongest[index]], ["random", context.candidates[random[index]]],
        ] as const) {
          await tx.suggestion.create({ data: {
            agentRunId: run.id, source, pairIndex: index, symbol: candidate.symbol,
            thesis: source === "agent" ? pick.thesis : source === "strongest_trend" ? "Strongest trend in the same candidate set: furthest above its 50-day average, in daily swings (ATR)." : "Seeded random candidate from the same set.",
            risks: source === "agent" ? pick.risks : ["Research comparison only; never an executable entry."],
            confidence: source === "agent" ? pick.confidence : null, createdAt: now,
            sessionDate: etParts(now).date, priceAtSuggestion: candidate.price,
            priceObservedAt: new Date(candidate.priceAt), stop: candidate.stop, target: candidate.target,
          } });
        }
      }
      return tx.agentRun.update({ where: { id: run.id }, data: {
        status: "ok", finishedAt: new Date(), runningSlot: null, costUsd: reply!.costUsd,
        ...tokenColumns(reply!.usage?.tokens),
        rawResult: reply!.raw, sessionId: reply!.sessionId, detail: picks.length ? null : "Agent abstained.",
      } });
    });
  } catch (error) {
    const usage = reply?.usage ?? (error instanceof AgentCliError ? error.usage : undefined);
    await savePlanReadings(db, usage?.plan ?? []);
    const cost = reply?.costUsd ?? (error instanceof AgentCliError ? error.costUsd : null);
    const validCost = cost !== null && Number.isFinite(cost) && cost >= 0 ? cost : null;
    return db.agentRun.update({ where: { id: run.id }, data: {
      status: "failed", finishedAt: new Date(), runningSlot: null, costUsd: validCost, ...tokenColumns(usage?.tokens),
      rawResult: reply?.raw ?? (error instanceof AgentCliError ? error.raw : null),
      detail: error instanceof KillSwitchOn ? STOPPED_MID_RUN_DETAIL : error instanceof AgentCliError ? error.message : "Invalid output, changed candidate set, or persistence failure; no suggestions saved.",
    } });
  }
}
/** The scheduled slot due now: on trading days only, from 8:30 AM ET until that day's close. */
export function scheduledAgentKey(now: Date) {
  const { date, minutes } = etParts(now);
  if (!isTradingDay(date) || minutes < 8 * 60 + 30 || minutes >= closeMinutes(date)) return null;
  return date + (minutes >= 12 * 60 + 30 ? ":midday" : ":preopen");
}
