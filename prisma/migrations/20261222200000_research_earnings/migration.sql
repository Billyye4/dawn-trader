-- CreateTable
CREATE TABLE "ResearchEarnings" (
    "symbol" TEXT NOT NULL,
    "reportDate" TEXT NOT NULL,
    "timing" TEXT,
    "fiscalYear" INTEGER,
    "fiscalQuarter" INTEGER,
    "epsEstimate" REAL,
    "epsActual" REAL,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("symbol", "reportDate")
);

-- CreateTable
CREATE TABLE "ResearchEarningsWindow" (
    "group" TEXT NOT NULL,
    "fromDate" TEXT NOT NULL,
    "throughDate" TEXT NOT NULL,
    "rejected" INTEGER NOT NULL,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("group", "fromDate")
);
