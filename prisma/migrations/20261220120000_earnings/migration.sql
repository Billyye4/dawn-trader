-- CreateTable
CREATE TABLE "EarningsEvent" (
    "symbol" TEXT NOT NULL,
    "reportDate" TEXT NOT NULL,
    "timing" TEXT,
    "verified" BOOLEAN,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("symbol", "reportDate")
);

-- CreateTable
CREATE TABLE "EarningsCoverage" (
    "symbol" TEXT NOT NULL PRIMARY KEY,
    "fromDate" TEXT NOT NULL,
    "throughDate" TEXT NOT NULL,
    "fetchedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "EarningsEvent_reportDate_idx" ON "EarningsEvent"("reportDate");
