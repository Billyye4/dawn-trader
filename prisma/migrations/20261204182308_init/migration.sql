-- CreateTable
CREATE TABLE "Symbol" (
    "symbol" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT,
    "onWatchlist" BOOLEAN NOT NULL DEFAULT true
);
