CREATE TABLE "AgentRun" (
 "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "screenRunId" INTEGER,
 "startedAt" DATETIME NOT NULL, "finishedAt" DATETIME, "status" TEXT NOT NULL, "detail" TEXT,
 "promptVersion" TEXT NOT NULL, "model" TEXT, "sessionId" TEXT, "costUsd" REAL,
 "reservedCents" INTEGER NOT NULL DEFAULT 0, "runningSlot" TEXT, "scheduleKey" TEXT,
 "ownerPid" INTEGER NOT NULL, "seed" INTEGER NOT NULL, "benchmark" TEXT, "benchmarkPrice" REAL,
 "context" JSONB, "rawResult" TEXT,
 CONSTRAINT "AgentRun_screenRunId_fkey" FOREIGN KEY ("screenRunId") REFERENCES "ScreenRun" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AgentRun_runningSlot_key" ON "AgentRun"("runningSlot");
CREATE UNIQUE INDEX "AgentRun_scheduleKey_key" ON "AgentRun"("scheduleKey");
CREATE INDEX "AgentRun_startedAt_idx" ON "AgentRun"("startedAt");
CREATE TABLE "Suggestion" (
 "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "agentRunId" INTEGER NOT NULL, "source" TEXT NOT NULL,
 "pairIndex" INTEGER NOT NULL, "symbol" TEXT NOT NULL, "thesis" TEXT NOT NULL, "risks" JSONB NOT NULL,
 "confidence" REAL, "status" TEXT NOT NULL DEFAULT 'proposed', "createdAt" DATETIME NOT NULL,
 "sessionDate" TEXT NOT NULL, "priceAtSuggestion" REAL NOT NULL, "priceObservedAt" DATETIME NOT NULL,
 "stop" REAL NOT NULL, "target" REAL NOT NULL,
 CONSTRAINT "Suggestion_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "AgentRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Suggestion_agentRunId_source_pairIndex_key" ON "Suggestion"("agentRunId","source","pairIndex");
CREATE INDEX "Suggestion_source_createdAt_idx" ON "Suggestion"("source","createdAt");
CREATE TABLE "SuggestionScore" (
 "suggestionId" INTEGER NOT NULL, "horizonDays" INTEGER NOT NULL, "returnPct" REAL NOT NULL,
 "benchmarkReturnPct" REAL NOT NULL, "excessReturnPct" REAL NOT NULL,
 "observedAt" DATETIME NOT NULL, "computedAt" DATETIME NOT NULL,
 PRIMARY KEY ("suggestionId","horizonDays"),
 CONSTRAINT "SuggestionScore_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "Suggestion" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
