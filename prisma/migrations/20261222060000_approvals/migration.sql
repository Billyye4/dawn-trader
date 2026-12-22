-- Approvals, practice answers and refused approvals. Adds three tables; changes nothing that exists.

-- CreateTable
CREATE TABLE "Approval" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "suggestionId" INTEGER NOT NULL,
    "decision" TEXT NOT NULL,
    "decidedAt" DATETIME NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "symbol" TEXT NOT NULL,
    "quantity" INTEGER,
    "limitCents" INTEGER,
    "stopCents" INTEGER,
    "targetCents" INTEGER,
    "switchId" INTEGER,
    "note" TEXT,
    "withdrawnAt" DATETIME,
    CONSTRAINT "Approval_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "Suggestion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PracticeAnswer" (
    "suggestionId" INTEGER NOT NULL PRIMARY KEY,
    "yes" BOOLEAN NOT NULL,
    "answeredAt" DATETIME NOT NULL,
    CONSTRAINT "PracticeAnswer_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "Suggestion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RiskEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ts" DATETIME NOT NULL,
    "suggestionId" INTEGER,
    "rule" TEXT NOT NULL,
    "detail" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "Approval_suggestionId_key" ON "Approval"("suggestionId");

-- CreateIndex
CREATE INDEX "Approval_decision_expiresAt_idx" ON "Approval"("decision", "expiresAt");

-- CreateIndex
CREATE INDEX "RiskEvent_ts_idx" ON "RiskEvent"("ts");
