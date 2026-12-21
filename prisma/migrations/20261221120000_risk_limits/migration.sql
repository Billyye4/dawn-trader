-- CreateTable
CREATE TABLE "RiskLimitChange" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "requestedAt" DATETIME NOT NULL,
    "key" TEXT NOT NULL,
    "oldValue" REAL NOT NULL,
    "newValue" REAL NOT NULL,
    "riskier" BOOLEAN NOT NULL,
    "effectiveAt" DATETIME NOT NULL,
    "cancelledAt" DATETIME
);

-- CreateTable
CREATE TABLE "PinCredential" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "hash" TEXT NOT NULL,
    "salt" TEXT NOT NULL,
    "costN" INTEGER NOT NULL,
    "costR" INTEGER NOT NULL,
    "costP" INTEGER NOT NULL,
    "setAt" DATETIME NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME
);

-- CreateTable
CREATE TABLE "SecurityEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ts" DATETIME NOT NULL,
    "kind" TEXT NOT NULL,
    "detail" TEXT
);

-- CreateIndex
CREATE INDEX "RiskLimitChange_key_effectiveAt_idx" ON "RiskLimitChange"("key", "effectiveAt");

-- CreateIndex
CREATE INDEX "SecurityEvent_ts_idx" ON "SecurityEvent"("ts");

