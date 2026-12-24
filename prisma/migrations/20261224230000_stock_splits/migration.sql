-- CreateTable
CREATE TABLE "StockSplit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "symbol" TEXT NOT NULL,
    "num" INTEGER NOT NULL,
    "den" INTEGER NOT NULL,
    "foundAt" DATETIME NOT NULL,
    "proof" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "StockSplit_symbol_foundAt_idx" ON "StockSplit"("symbol", "foundAt");
