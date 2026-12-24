-- AlterTable
ALTER TABLE "IngestRun" ADD COLUMN "inputTokens" INTEGER;
ALTER TABLE "IngestRun" ADD COLUMN "cacheWriteTokens" INTEGER;
ALTER TABLE "IngestRun" ADD COLUMN "cacheReadTokens" INTEGER;
ALTER TABLE "IngestRun" ADD COLUMN "outputTokens" INTEGER;

-- AlterTable
ALTER TABLE "AgentRun" ADD COLUMN "inputTokens" INTEGER;
ALTER TABLE "AgentRun" ADD COLUMN "cacheWriteTokens" INTEGER;
ALTER TABLE "AgentRun" ADD COLUMN "cacheReadTokens" INTEGER;
ALTER TABLE "AgentRun" ADD COLUMN "outputTokens" INTEGER;

-- CreateTable
CREATE TABLE "PlanLimit" (
    "window" TEXT NOT NULL PRIMARY KEY,
    "usedPct" REAL NOT NULL,
    "resetsAt" DATETIME NOT NULL,
    "readAt" DATETIME NOT NULL
);
