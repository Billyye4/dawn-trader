import { POLICIES, policyOf } from "./policy";
import type { CandidatePolicy } from "./schema";

// The Agent page's "Agent versus baselines" rows for one candidate policy:
// for each source and horizon, how many picks are scored, the share with a
// positive excess return over the benchmark, and the mean excess. Pure, so
// the split by policy can be tested without the page.

export const SOURCES = ["agent", "strongest_trend", "random"] as const;
export const SOURCE_LABEL: Record<(typeof SOURCES)[number], string> = {
  agent: "Agent", strongest_trend: "Strongest trend", random: "Random",
};
export const HORIZONS = [1, 5, 20] as const;

export interface ScoreRow {
  /** The run's candidate policy; anything unknown counts as research mode. */
  policy: string | null;
  source: string;
  horizonDays: number;
  excessReturnPct: number;
}

export interface ComparisonRow {
  source: (typeof SOURCES)[number];
  days: (typeof HORIZONS)[number];
  scored: number;
  positiveShare: number | null;
  meanExcessPct: number | null;
}

export function comparisonRows(scores: readonly ScoreRow[]): ComparisonRow[] {
  return SOURCES.flatMap((source) => HORIZONS.map((days) => {
    const rows = scores.filter((s) => s.source === source && s.horizonDays === days);
    return {
      source, days, scored: rows.length,
      positiveShare: rows.length ? rows.filter((r) => r.excessReturnPct > 0).length / rows.length : null,
      meanExcessPct: rows.length ? rows.reduce((a, r) => a + r.excessReturnPct, 0) / rows.length : null,
    };
  }));
}

/** One table per candidate policy. Gated and research-mode scores are never pooled. */
export function comparisonByPolicy(scores: readonly ScoreRow[]): Record<CandidatePolicy, ComparisonRow[]> {
  return Object.fromEntries(POLICIES.map((p) => [p, comparisonRows(scores.filter((s) => policyOf(s.policy) === p))])) as Record<CandidatePolicy, ComparisonRow[]>;
}
