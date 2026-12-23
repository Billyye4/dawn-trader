-- CreateTable
CREATE TABLE "MyPick" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "symbol" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "bought" BOOLEAN NOT NULL,
    "watched" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "withdrawnAt" DATETIME,
    "soldAt" DATETIME,
    "saleReason" TEXT,
    "openKey" TEXT
);

-- CreateIndex
CREATE UNIQUE INDEX "MyPick_openKey_key" ON "MyPick"("openKey");

-- CreateIndex
CREATE INDEX "MyPick_createdAt_idx" ON "MyPick"("createdAt");
