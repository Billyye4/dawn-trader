import type { PrismaClient } from "@/generated/prisma/client";
import { monthStart } from "@/lib/agent/budget";
import { PLAN_WINDOWS, type PlanWindow } from "@/lib/claude-usage/read";

// How much of your Claude plan is used, and how much of that Dawn used. For
// display only: nothing here can block a run (the agent's budget is budget.ts).

const HOUR_MS = 3_600_000;
/** From here the bar changes color. */
export const HIGH_PCT = 80;
/** A reading older than this is dimmed: outside market hours Dawn reads it hourly. */
export const OLD_READING_MS = 90 * 60_000;

export type LimitState =
  | { state: "read"; pct: number; resetsAt: Date; readAt: Date; old: boolean }
  /** It has reset since it was last read, so the old percent means nothing. */
  | { state: "reset" }
  /** Claude ran and reported tokens, but not this. */
  | { state: "unreported" }
  /** Dawn hasn't read it yet. */
  | { state: "waiting" };
export type PlanLimits = Record<PlanWindow, LimitState>;

export async function loadPlanLimits(db: PrismaClient, now: Date): Promise<PlanLimits> {
  const [rows, lastRun] = await Promise.all([
    db.planLimit.findMany(),
    db.ingestRun.findFirst({ where: { outputTokens: { gt: 0 }, startedAt: { lte: now } }, orderBy: { startedAt: "desc" }, select: { startedAt: true } }),
  ]);
  const stateOf = (window: PlanWindow): LimitState => {
    const row = rows.find((r) => r.window === window);
    if (!row) return { state: lastRun ? "unreported" : "waiting" };
    // A run since the reset would have brought a new reading, if Claude still reported it.
    if (row.resetsAt <= now) return { state: lastRun && lastRun.startedAt > row.resetsAt ? "unreported" : "reset" };
    return {
      state: "read", pct: Math.round(row.usedPct), resetsAt: row.resetsAt, readAt: row.readAt,
      old: now.getTime() - row.readAt.getTime() > OLD_READING_MS,
    };
  };
  return Object.fromEntries(PLAN_WINDOWS.map((w) => [w, stateOf(w)])) as PlanLimits;
}

/** The higher of the two percentages, for small screens. */
export function highestPct(limits: PlanLimits): number | null {
  const read = PLAN_WINDOWS.flatMap((w) => { const l = limits[w]; return l.state === "read" ? [l.pct] : []; });
  return read.length ? Math.max(...read) : null;
}

// ---- Dawn's part ----

const JOBS: Record<string, string> = { quotes: "Prices", portfolio: "Account", bars: "Daily candles", candles: "Prices", earnings: "Earnings" };
const jobOf = (kind: string) => JOBS[kind] ?? (kind.startsWith("earnings") ? "Earnings" : "Research");

export interface SpanUse {
  /** null when no run in the span reported its tokens. */
  tokens: number | null;
  /** What the same use costs at API prices. Not a bill. */
  valueUsd: number;
  /** Runs that used Claude but have no token count. */
  uncounted: number;
}
export interface DawnUse {
  fiveHours: SpanUse;
  sevenDays: SpanUse;
  month: SpanUse;
  /** Each job's share of the last 7 days' value, largest first. They add up to 100. */
  jobs: { label: string; percent: number }[];
}

interface Run { startedAt: Date; label: string; valueUsd: number; costUnknown: boolean; tokens: number | null }

function spanUse(runs: Run[]): SpanUse {
  const counted = runs.filter((r) => r.tokens !== null);
  const uncounted = runs.filter((r) => r.tokens === null && (r.valueUsd > 0 || r.costUnknown)).length;
  return {
    tokens: counted.length === 0 && uncounted > 0 ? null : counted.reduce((n, r) => n + r.tokens!, 0),
    valueUsd: runs.reduce((n, r) => n + r.valueUsd, 0),
    uncounted,
  };
}

/** Whole percentages that add up to 100: the largest remainders are rounded up. */
export function wholePercents(values: number[]): number[] {
  const total = values.reduce((n, v) => n + v, 0);
  if (!(total > 0)) return values.map(() => 0);
  const exact = values.map((v) => (v / total) * 100);
  const out = exact.map(Math.floor);
  let left = 100 - out.reduce((n, v) => n + v, 0);
  const byRemainder = exact.map((v, i) => ({ i, rest: v - Math.floor(v) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of byRemainder) {
    if (left-- <= 0) break;
    out[i]++;
  }
  return out;
}

export async function loadDawnUse(db: PrismaClient, now: Date): Promise<DawnUse> {
  const month = monthStart(now);
  const week = new Date(now.getTime() - 7 * 24 * HOUR_MS);
  const where = { startedAt: { gte: month < week ? month : week, lte: now } };
  const tokens = { inputTokens: true, cacheWriteTokens: true, cacheReadTokens: true, outputTokens: true } as const;
  const [ingest, agent] = await Promise.all([
    db.ingestRun.findMany({ where, select: { startedAt: true, kind: true, status: true, costUsd: true, ...tokens } }),
    db.agentRun.findMany({ where, select: { startedAt: true, status: true, costUsd: true, reservedCents: true, ...tokens } }),
  ]);
  const total = (r: { inputTokens: number | null; cacheWriteTokens: number | null; cacheReadTokens: number | null; outputTokens: number | null }) =>
    r.inputTokens === null || r.cacheWriteTokens === null || r.cacheReadTokens === null || r.outputTokens === null
      ? null : r.inputTokens + r.cacheWriteTokens + r.cacheReadTokens + r.outputTokens;
  const runs: Run[] = [
    ...ingest.map((r) => ({
      startedAt: r.startedAt, label: jobOf(r.kind), valueUsd: r.costUsd ?? 0,
      costUnknown: r.costUsd === null && r.status !== "running", tokens: total(r),
    })),
    // An unknown agent cost counts as its reserved maximum, as in the budget.
    ...agent.map((r) => ({
      startedAt: r.startedAt, label: "Agent", valueUsd: r.costUsd ?? (r.status === "running" ? 0 : r.reservedCents / 100), costUnknown: false, tokens: total(r),
    })),
  ];
  const since = (from: Date) => runs.filter((r) => r.startedAt >= from);
  const lastWeek = since(week);
  const byJob = new Map<string, number>();
  for (const r of lastWeek) if (r.valueUsd > 0) byJob.set(r.label, (byJob.get(r.label) ?? 0) + r.valueUsd);
  const jobs = [...byJob].sort((a, b) => b[1] - a[1]);
  const percents = wholePercents(jobs.map(([, v]) => v));
  return {
    fiveHours: spanUse(since(new Date(now.getTime() - 5 * HOUR_MS))),
    sevenDays: spanUse(lastWeek),
    month: spanUse(since(month)),
    jobs: jobs.map(([label], i) => ({ label, percent: percents[i] })),
  };
}
