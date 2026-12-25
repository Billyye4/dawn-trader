-- CreateTable
CREATE TABLE "IntradayBar" (
    "symbol" TEXT NOT NULL,
    "ts" DATETIME NOT NULL,
    "open" REAL NOT NULL,
    "high" REAL NOT NULL,
    "low" REAL NOT NULL,
    "close" REAL NOT NULL,
    "volume" REAL NOT NULL,
    "fetchedAt" DATETIME NOT NULL,

    PRIMARY KEY ("symbol", "ts"),
    CONSTRAINT "IntradayBar_symbol_fkey" FOREIGN KEY ("symbol") REFERENCES "Symbol" ("symbol") ON DELETE CASCADE ON UPDATE CASCADE
);
