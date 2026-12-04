-- CreateTable
CREATE TABLE "Bar" (
    "symbol" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "ts" DATETIME NOT NULL,
    "open" REAL NOT NULL,
    "high" REAL NOT NULL,
    "low" REAL NOT NULL,
    "close" REAL NOT NULL,
    "volume" REAL NOT NULL,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("symbol", "interval", "ts"),
    CONSTRAINT "Bar_symbol_fkey" FOREIGN KEY ("symbol") REFERENCES "Symbol" ("symbol") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Quote" (
    "symbol" TEXT NOT NULL,
    "ts" DATETIME NOT NULL,
    "last" REAL NOT NULL,
    "bid" REAL,
    "ask" REAL,
    "previousClose" REAL,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("symbol", "ts"),
    CONSTRAINT "Quote_symbol_fkey" FOREIGN KEY ("symbol") REFERENCES "Symbol" ("symbol") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PortfolioSnapshot" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ts" DATETIME NOT NULL,
    "accountValue" REAL NOT NULL,
    "cash" REAL NOT NULL,
    "buyingPower" REAL NOT NULL
);

-- CreateTable
CREATE TABLE "Position" (
    "snapshotId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "avgCost" REAL NOT NULL,
    "marketValue" REAL NOT NULL,

    PRIMARY KEY ("snapshotId", "symbol"),
    CONSTRAINT "Position_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "PortfolioSnapshot" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "IngestRun" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "kind" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL,
    "written" INTEGER NOT NULL DEFAULT 0,
    "rejected" INTEGER NOT NULL DEFAULT 0,
    "detail" TEXT
);

-- CreateIndex
CREATE UNIQUE INDEX "PortfolioSnapshot_ts_key" ON "PortfolioSnapshot"("ts");

-- CreateIndex
CREATE INDEX "IngestRun_kind_startedAt_idx" ON "IngestRun"("kind", "startedAt");
