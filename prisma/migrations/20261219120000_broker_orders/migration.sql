-- AlterTable
ALTER TABLE "PortfolioSnapshot" ADD COLUMN "tradeApprovals" BOOLEAN;

-- CreateTable
CREATE TABLE "BrokerOrder" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "brokerId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "quantity" REAL,
    "state" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "placedAgent" TEXT,
    "agentInitiated" BOOLEAN,
    "firstSeenAt" DATETIME NOT NULL,
    "lastSeenAt" DATETIME NOT NULL,
    "placedByDawn" BOOLEAN NOT NULL DEFAULT false,
    "acknowledgedAt" DATETIME
);

-- CreateIndex
CREATE UNIQUE INDEX "BrokerOrder_brokerId_key" ON "BrokerOrder"("brokerId");

-- CreateIndex
CREATE INDEX "BrokerOrder_placedByDawn_acknowledgedAt_idx" ON "BrokerOrder"("placedByDawn", "acknowledgedAt");

