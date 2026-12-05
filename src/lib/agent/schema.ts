import { z } from "zod";
export const PROMPT_VERSION = "suggestions-v1";
export const pickSchema = z.object({
  symbol: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/),
  thesis: z.string().min(1).max(2000),
  risks: z.array(z.string().min(1).max(500)).min(1).max(8),
  confidence: z.number().finite().min(0).max(1),
}).strict();
export const outputSchema = z.object({ picks: z.array(pickSchema).max(3) }).strict();
export function validatePicks(value: unknown, survivors: readonly string[]) {
  const parsed = outputSchema.parse(value);
  const seen = new Set<string>();
  for (const p of parsed.picks) {
    if (!survivors.includes(p.symbol) || seen.has(p.symbol)) throw new Error("Pick is duplicated or outside the survivor set.");
    seen.add(p.symbol);
  }
  return parsed.picks;
}
export interface Candidate {
  symbol: string; score: number; price: number; priceAt: string;
  stop: number; target: number; indicators: unknown; backtests: unknown;
}
export interface AgentContext {
  screenRunId: number; asOf: string; sessionDate: string; benchmark: string; benchmarkPrice: number;
  candidates: Candidate[]; monthlyBudgetUsd: number; maxRunUsd: number;
}
export const DAWN_TOOLS = ["candidates", "history", "performance", "portfolio"] as const;
