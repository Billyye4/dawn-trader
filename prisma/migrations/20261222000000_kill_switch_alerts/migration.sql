-- The kill switch and Windows alerts. Adds three tables; changes nothing that exists.

-- CreateTable
CREATE TABLE "KillSwitchChange" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "at" DATETIME NOT NULL,
    "on" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "Alert" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 1,
    "lastTryAt" DATETIME NOT NULL,
    "shownAt" DATETIME,
    "error" TEXT
);

-- CreateTable
CREATE TABLE "AlertPreference" (
    "kind" TEXT NOT NULL PRIMARY KEY,
    "on" BOOLEAN NOT NULL,
    "changedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "Alert_key_key" ON "Alert"("key");

-- CreateIndex
CREATE INDEX "Alert_createdAt_idx" ON "Alert"("createdAt");
