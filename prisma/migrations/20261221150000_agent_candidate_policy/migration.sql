-- Research mode (docs/research/agent-research-mode.md): which candidate set a run used.
-- Every existing run used the gated set, so the default covers them. A plain ADD COLUMN
-- keeps the table and its suggestions in place instead of rebuilding it.
ALTER TABLE "AgentRun" ADD COLUMN "candidatePolicy" TEXT NOT NULL DEFAULT 'gated';
