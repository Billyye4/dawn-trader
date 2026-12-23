-- Sales at a stop or target. "Order" can hold a sale as well as a buy, so its
-- suggestionId may now be empty; SQLite can only change that by copying the
-- table. Every existing row is kept. Adds one table and two other columns.

-- AlterTable
ALTER TABLE "KillSwitchChange" ADD COLUMN "haltsExits" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "RiskEvent" ADD COLUMN "orderId" INTEGER;

-- CreateTable
CREATE TABLE "ExitCheck" (
    "entryId" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "checkedAt" DATETIME,
    "lastCents" INTEGER,
    "dueSince" DATETIME,
    "rule" TEXT,
    "detail" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ExitCheck_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Order" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "suggestionId" INTEGER,
    "entryId" INTEGER,
    "attempt" INTEGER,
    "reason" TEXT,
    "key" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "limitCents" INTEGER NOT NULL,
    "stopCents" INTEGER NOT NULL,
    "targetCents" INTEGER NOT NULL,
    "switchId" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "brokerId" TEXT,
    "startedAt" DATETIME NOT NULL,
    "cancelAfter" DATETIME NOT NULL,
    "cancelReason" TEXT,
    "cancelAt" DATETIME,
    "looks" INTEGER NOT NULL DEFAULT 0,
    "lastLookAt" DATETIME,
    "filledQty" INTEGER NOT NULL DEFAULT 0,
    "avgFillPrice" REAL,
    "finishedAt" DATETIME,
    "problem" TEXT,
    "problemAt" DATETIME,
    CONSTRAINT "Order_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "Suggestion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Order_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Order" ("avgFillPrice", "brokerId", "cancelAfter", "cancelAt", "cancelReason", "filledQty", "finishedAt", "id", "key", "lastLookAt", "limitCents", "looks", "problem", "problemAt", "quantity", "side", "startedAt", "status", "stopCents", "suggestionId", "switchId", "symbol", "targetCents") SELECT "avgFillPrice", "brokerId", "cancelAfter", "cancelAt", "cancelReason", "filledQty", "finishedAt", "id", "key", "lastLookAt", "limitCents", "looks", "problem", "problemAt", "quantity", "side", "startedAt", "status", "stopCents", "suggestionId", "switchId", "symbol", "targetCents" FROM "Order";
DROP TABLE "Order";
ALTER TABLE "new_Order" RENAME TO "Order";
CREATE UNIQUE INDEX "Order_suggestionId_key" ON "Order"("suggestionId");
CREATE UNIQUE INDEX "Order_key_key" ON "Order"("key");
CREATE UNIQUE INDEX "Order_brokerId_key" ON "Order"("brokerId");
CREATE INDEX "Order_finishedAt_idx" ON "Order"("finishedAt");
CREATE INDEX "Order_startedAt_idx" ON "Order"("startedAt");
CREATE UNIQUE INDEX "Order_entryId_attempt_key" ON "Order"("entryId", "attempt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
