-- CreateTable
CREATE TABLE "StockThemeChange" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "requestedAt" DATETIME NOT NULL,
    "symbol" TEXT NOT NULL,
    "oldTheme" TEXT,
    "newTheme" TEXT NOT NULL,
    "effectiveAt" DATETIME NOT NULL,
    "cancelledAt" DATETIME
);

-- CreateIndex
CREATE INDEX "StockThemeChange_symbol_effectiveAt_idx" ON "StockThemeChange"("symbol", "effectiveAt");

