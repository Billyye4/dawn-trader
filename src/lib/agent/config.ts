import { env } from "@/lib/env";
import type { AgentConfig } from "./run";
export function agentConfig(): AgentConfig {
  return { enabled: env.DAWN_AGENT_ENABLED, researchMode: env.DAWN_AGENT_RESEARCH_MODE, databaseUrl: env.DATABASE_URL,
    monthlyBudgetUsd: env.DAWN_AGENT_MONTHLY_USD, maxRunUsd: env.DAWN_AGENT_MAX_RUN_USD, model: env.DAWN_AGENT_MODEL };
}
