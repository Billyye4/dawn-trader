CREATE TABLE "ScreenRun" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "ts" DATETIME NOT NULL,
  "asOf" DATETIME NOT NULL,
  "kind" TEXT NOT NULL,
  "ruleSetVersion" TEXT NOT NULL,
  "validationVersion" TEXT NOT NULL,
  "config" JSONB NOT NULL,
  "cacheKey" TEXT NOT NULL,
  "sourceIngestId" INTEGER,
  "watchlistKey" TEXT NOT NULL
);
CREATE UNIQUE INDEX "ScreenRun_cacheKey_key" ON "ScreenRun"("cacheKey");
CREATE INDEX "ScreenRun_kind_ts_idx" ON "ScreenRun"("kind", "ts");
CREATE TABLE "ScreenResult" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "screenRunId" INTEGER NOT NULL,
  "symbol" TEXT NOT NULL,
  "barAt" DATETIME,
  "score" REAL NOT NULL,
  "indicators" JSONB NOT NULL,
  "rules" JSONB NOT NULL,
  "passed" BOOLEAN NOT NULL,
  "failedRule" TEXT,
  "stop" REAL,
  "target" REAL,
  "eligible" BOOLEAN NOT NULL,
  "gateFailure" TEXT,
  CONSTRAINT "ScreenResult_screenRunId_fkey" FOREIGN KEY ("screenRunId") REFERENCES "ScreenRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ScreenResult_screenRunId_symbol_key" ON "ScreenResult"("screenRunId", "symbol");
CREATE TABLE "BacktestResult" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "screenResultId" INTEGER NOT NULL,
  "period" TEXT NOT NULL,
  "samples" INTEGER NOT NULL,
  "hits" INTEGER NOT NULL,
  "pending" INTEGER NOT NULL,
  "hitRate" REAL,
  "hitRateLow" REAL,
  "hitRateHigh" REAL,
  "avgNetReturnPct" REAL,
  "passed" BOOLEAN NOT NULL,
  "failedRule" TEXT,
  "trades" JSONB NOT NULL,
  CONSTRAINT "BacktestResult_screenResultId_fkey" FOREIGN KEY ("screenResultId") REFERENCES "ScreenResult" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BacktestResult_screenResultId_period_key" ON "BacktestResult"("screenResultId", "period");
