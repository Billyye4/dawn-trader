-- Orders Dawn sends and what happened to each. Adds two tables; changes nothing that exists.

-- CreateTable
CREATE TABLE "Order" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "suggestionId" INTEGER NOT NULL,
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
    CONSTRAINT "Order_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "Suggestion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrderEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderId" INTEGER NOT NULL,
    "at" DATETIME NOT NULL,
    "status" TEXT NOT NULL,
    "filledQty" INTEGER NOT NULL,
    "detail" TEXT NOT NULL,
    CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "Order_suggestionId_key" ON "Order"("suggestionId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_key_key" ON "Order"("key");

-- CreateIndex
CREATE UNIQUE INDEX "Order_brokerId_key" ON "Order"("brokerId");

-- CreateIndex
CREATE INDEX "Order_finishedAt_idx" ON "Order"("finishedAt");

-- CreateIndex
CREATE INDEX "Order_startedAt_idx" ON "Order"("startedAt");

-- CreateIndex
CREATE INDEX "OrderEvent_orderId_id_idx" ON "OrderEvent"("orderId", "id");
