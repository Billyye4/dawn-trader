import type { PrismaClient } from "@/generated/prisma/client";
import { VALIDATION } from "@/lib/backtest/engine";
import { billingCycle } from "@/lib/reserve";
import { etToUtc } from "@/lib/worker/schedule";
import { SOURCE_LABEL, SOURCES } from "./comparison";
import { POLICIES, policyOf } from "./policy";
import { RESEARCH_PROMPT_VERSION, type CandidatePolicy } from "./schema";

// Dollar scoring: the 5-session suggestion scores shown as money, with the same
// pretend amount put into every pick. A view of SuggestionScore and nothing
// more: no order, no account, no cash. The checklist must never read it.

/** The horizon the research check uses (docs/research/agent-research-mode-v2.md). */
export const DOLLAR_HORIZON = 5;
/** The research check's own numbers: too few below 10 picks, run at 40 or on the date. Its 10 must also have had a choice. */
export const CHECK_MIN_PICKS = 10;
export const CHECK_PICKS = 40;
export const CHECK_DATE_TEXT = "Feb 15, 2027";

export const DOLLAR_SOURCES = [...SOURCES, "spy"] as const;
export type DollarSource = (typeof DOLLAR_SOURCES)[number];
export const DOLLAR_SOURCE_LABEL: Record<DollarSource, string> = { ...SOURCE_LABEL, spy: "SPY" };

export interface DollarPick {
  runId: number;
  pairIndex: number;
  policy: string | null;
  source: string;
  /** The 5-session score, or null while it's waiting for one. */
  score: { returnPct: number; benchmarkReturnPct: number; observedAt: Date } | null;
}

export interface DollarRow {
  source: DollarSource;
  cycleDollars: number;
  totalDollars: number;
  averageDollars: number | null;
}

export interface DollarTable {
  /** Agent picks counted: its two baseline picks are scored too. */
  picks: number;
  cyclePicks: number;
  /** Agent picks still waiting for all three scores. */
  waiting: number;
  rows: DollarRow[];
}

export interface Cycle {
  /** First and last day, as ET dates ("YYYY-MM-DD"), both included. */
  start: string;
  due: string;
}

/** What `amountCents` put into one pick would have made, in dollars, after the round-trip cost. */
export function pickDollars(amountCents: number, returnPct: number, costBps: number = VALIDATION.costBps): number {
  return (amountCents / 100) * (returnPct / 100 - costBps / 10_000);
}

/** One candidate policy's table. Only complete sets count, so every source is measured on the same picks. */
function dollarTable(picks: readonly DollarPick[], amountCents: number, cycle: Cycle): DollarTable {
  const sets = new Map<string, Partial<Record<string, DollarPick>>>();
  for (const p of picks) {
    const key = `${p.runId}:${p.pairIndex}`;
    sets.set(key, { ...sets.get(key), [p.source]: p });
  }
  const total: Record<DollarSource, number> = { agent: 0, strongest_trend: 0, random: 0, spy: 0 };
  const inCycle: Record<DollarSource, number> = { agent: 0, strongest_trend: 0, random: 0, spy: 0 };
  let counted = 0, cyclePicks = 0, waiting = 0;
  for (const set of sets.values()) {
    if (!set.agent) continue;
    const agent = set.agent.score, strongest = set.strongest_trend?.score, random = set.random?.score;
    if (!agent || !strongest || !random) { waiting++; continue; }
    // Daily bars are stamped at midnight UTC of their session date.
    const closed = agent.observedAt.toISOString().slice(0, 10);
    const thisCycle = closed >= cycle.start && closed <= cycle.due;
    counted++;
    if (thisCycle) cyclePicks++;
    const returns: Record<DollarSource, number> = {
      agent: agent.returnPct, strongest_trend: strongest.returnPct, random: random.returnPct, spy: agent.benchmarkReturnPct,
    };
    for (const source of DOLLAR_SOURCES) {
      const dollars = pickDollars(amountCents, returns[source]);
      total[source] += dollars;
      if (thisCycle) inCycle[source] += dollars;
    }
  }
  return {
    picks: counted, cyclePicks, waiting,
    rows: DOLLAR_SOURCES.map((source) => ({
      source, cycleDollars: inCycle[source], totalDollars: total[source],
      averageDollars: counted ? total[source] / counted : null,
    })),
  };
}

/** One table per candidate policy. Gated and research-mode picks are never pooled. */
export function dollarsByPolicy(picks: readonly DollarPick[], amountCents: number, cycle: Cycle): Record<CandidatePolicy, DollarTable> {
  return Object.fromEntries(
    POLICIES.map((p) => [p, dollarTable(picks.filter((x) => policyOf(x.policy) === p), amountCents, cycle)]),
  ) as Record<CandidatePolicy, DollarTable>;
}

/** How much a number of scored picks can say, in the research check's own terms. */
export function sampleNote(picks: number): string {
  if (picks < CHECK_MIN_PICKS) return "too few to judge";
  if (picks < CHECK_PICKS) return "not enough for a verdict yet";
  return "enough to run the research check";
}

export interface DollarScores {
  tables: Record<CandidatePolicy, DollarTable>;
  cycle: Cycle;
  /** Research-mode agent picks the research check would count: its prompt version, with a 5-session score. */
  checkPicks: number;
  /** Those whose run had at least 2 stocks to choose from. With one, all three sources must match, so it shows nothing. */
  checkPicksWithChoice: number;
  /** What the agent's own runs cost this cycle (held amounts count until settled). Never subtracted. */
  agentCostUsd: number;
}

/** Whether a run's stored context had at least 2 candidates. Anything unreadable counts as no choice. */
export function hadChoice(context: unknown): boolean {
  const candidates = (context as { candidates?: unknown } | null | undefined)?.candidates;
  return Array.isArray(candidates) && candidates.length >= 2;
}

export async function loadDollarScores(db: PrismaClient, now: Date, amountCents: number, dueDay: number): Promise<DollarScores> {
  const { start, due } = billingCycle(now, dueDay);
  const [suggestions, runs] = await Promise.all([
    db.suggestion.findMany({
      select: {
        agentRunId: true, pairIndex: true, source: true,
        run: { select: { candidatePolicy: true, promptVersion: true, context: true } },
        scores: { where: { horizonDays: DOLLAR_HORIZON }, select: { returnPct: true, benchmarkReturnPct: true, observedAt: true } },
      },
    }),
    db.agentRun.findMany({ where: { startedAt: { gte: etToUtc(start, 0), lte: now } }, select: { costUsd: true, reservedCents: true } }),
  ]);
  const checked = suggestions.filter((s) => s.source === "agent" && policyOf(s.run.candidatePolicy) === "screen-only"
    && s.run.promptVersion === RESEARCH_PROMPT_VERSION && s.scores.length > 0);
  return {
    tables: dollarsByPolicy(
      suggestions.map((s) => ({ runId: s.agentRunId, pairIndex: s.pairIndex, policy: s.run.candidatePolicy, source: s.source, score: s.scores[0] ?? null })),
      amountCents, { start, due },
    ),
    cycle: { start, due },
    checkPicks: checked.length,
    checkPicksWithChoice: checked.filter((s) => hadChoice(s.run.context)).length,
    agentCostUsd: runs.reduce((n, r) => n + (r.costUsd ?? r.reservedCents / 100), 0),
  };
}
