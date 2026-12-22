import type { CandidatePolicy } from "./schema";

// Research mode (docs/research/agent-research-mode-v3.md): how a run's candidate
// policy is named on the dashboard, and why a research-mode candidate failed
// the backtest gate, in plain words. Research-mode runs are always shown and
// scored apart from gated ones, never pooled.

export const POLICIES: readonly CandidatePolicy[] = ["gated", "screen-only"];

export const POLICY_LABEL: Record<CandidatePolicy, string> = {
  "gated": "Gated",
  "screen-only": "Research mode (failed the gate)",
};

/** A stored policy, read defensively: anything unknown counts as research mode, so it is never pooled with gated runs. */
export function policyOf(value: string | null | undefined): CandidatePolicy {
  return value === "gated" ? "gated" : "screen-only";
}

const RULE_TEXT: Record<string, string> = {
  "min-samples": "too few past trades",
  "wilson-lower-bound": "hit rate too uncertain",
  "nonpositive-net-return": "no average gain after costs",
};
const PERIOD_TEXT: Record<string, string> = { "in-sample": "the in-sample period", holdout: "the holdout period" };

/** "in-sample:min-samples" as "too few past trades in the in-sample period"; unknown codes are shown as they are. */
export function gateFailureText(code: string | null | undefined): string {
  if (!code) return "reason not recorded";
  const [period, rule] = code.split(":");
  if (rule && RULE_TEXT[rule] && PERIOD_TEXT[period]) return `${RULE_TEXT[rule]} in ${PERIOD_TEXT[period]}`;
  return code;
}

/** The gate failure the run's frozen context recorded for a symbol, if any. */
export function gateFailureFrom(context: unknown, symbol: string): string | null {
  const candidates = (context as { candidates?: unknown } | null)?.candidates;
  if (!Array.isArray(candidates)) return null;
  const found = candidates.find((c): c is { symbol: string; gateFailure?: unknown } => typeof c === "object" && c !== null && (c as { symbol?: unknown }).symbol === symbol);
  return typeof found?.gateFailure === "string" ? found.gateFailure : null;
}

/** The inbox label for a suggestion: null for a gated run. */
export function researchLabel(policy: string | null | undefined, context: unknown, symbol: string): string | null {
  if (policyOf(policy) === "gated") return null;
  return `Research mode. Failed the backtest gate: ${gateFailureText(gateFailureFrom(context, symbol))}. Research only; it can never become an order.`;
}
